"""MusicBrainz, Wikipedia und ListenBrainz: Zusatzwissen zu Interpreten und Alben.

Alles landet nur in der App-Datenbank (Tabelle `mb_cache`), nie in den
Musikdateien. Jede Anfrage wird zwischengespeichert: gefundene Daten 30 Tage,
nicht gefundene 7 Tage. MusicBrainz erlaubt höchstens eine Anfrage pro Sekunde.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from . import db
from .scanner import norm

log = logging.getLogger("bulldogbeats.mb")

MB = os.environ.get("MUSICBRAINZ_URL", "https://musicbrainz.org/ws/2").rstrip("/")
LB_SIMILAR = os.environ.get("LISTENBRAINZ_SIMILAR_URL", "https://labs.api.listenbrainz.org/similar-artists/json")
LB_ALGO = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30"
WIKIDATA = os.environ.get("WIKIDATA_URL", "https://www.wikidata.org/wiki/Special:EntityData")
WIKIPEDIA = os.environ.get("WIKIPEDIA_URL", "https://{lang}.wikipedia.org")
UA = "BulldogBeats/1.0"
FRESH, RETRY = 30 * 86400, 7 * 86400

_mb_lock = threading.Lock()
_mb_last = 0.0
_key_locks: dict[str, threading.Lock] = {}
_key_locks_guard = threading.Lock()
_fg_waiting = 0  # Anfragen von geöffneten Seiten, die gerade auf MusicBrainz warten
_refreshing: set[str] = set()
prefetch_state = {"running": False, "done": 0, "total": 0, "last_pass": None}


def _background() -> bool:
    return threading.current_thread().name.startswith("mb-")


def _get(url: str, params: dict | None = None, timeout: float = 15):
    if params:
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _mb(path: str, **params):
    """MusicBrainz-Anfrage mit höchstens einer Anfrage pro Sekunde."""
    global _mb_last, _fg_waiting
    params["fmt"] = "json"
    bg = _background()
    if bg:
        # Vorladen im Hintergrund lässt geöffnete Seiten immer vor
        while _fg_waiting > 0:
            time.sleep(0.3)
    else:
        _fg_waiting += 1
    try:
        return _mb_locked(path, params)
    finally:
        if not bg:
            _fg_waiting -= 1


def _mb_locked(path: str, params: dict):
    global _mb_last
    with _mb_lock:
        for attempt in range(5):
            wait = 1.1 - (time.time() - _mb_last)
            if wait > 0:
                time.sleep(wait)
            try:
                return _get(f"{MB}/{path}", params)
            except urllib.error.HTTPError as e:
                # 503 = MusicBrainz ist ausgelastet oder bremst: kurz warten und noch einmal
                if e.code not in (429, 502, 503, 504) or attempt == 4:
                    raise
                try:
                    pause = float(e.headers.get("Retry-After") or 0)
                except ValueError:
                    pause = 0
                time.sleep(max(pause, 1.5 * (attempt + 1)))
            finally:
                _mb_last = time.time()


# ---------------------------------------------------------------- Zwischenspeicher

def _cached(key: str, build):
    """Gespeichertes Ergebnis zurückgeben oder mit `build()` neu holen (einmal je Schlüssel gleichzeitig)."""
    con = db.connect()
    r = con.execute("SELECT data, fetched FROM mb_cache WHERE key=?", (key,)).fetchone()
    if r:
        data = json.loads(r[0])
        age = time.time() - r[1]
        if age < (FRESH if data.get("found") else RETRY):
            return data
        if not _background():
            # Veraltet: sofort den letzten Stand zeigen und im Hintergrund auffrischen
            if key not in _refreshing:
                _refreshing.add(key)

                def refresh():
                    try:
                        _build_and_store(key, build, r)
                    finally:
                        _refreshing.discard(key)
                threading.Thread(target=refresh, daemon=True, name="mb-refresh").start()
            return data
    return _build_and_store(key, build, r)


def _build_and_store(key: str, build, r):
    with _key_locks_guard:
        lock = _key_locks.setdefault(key, threading.Lock())
    with lock:
        r = db.connect().execute("SELECT data, fetched FROM mb_cache WHERE key=?", (key,)).fetchone()
        if r and time.time() - r[1] < 5:
            return json.loads(r[0])
        try:
            data = build()
        except Exception as e:
            log.warning("MusicBrainz/Wikipedia für %s: %s", key, e)
            if r:
                return json.loads(r[0])
            return {"found": False, "error": "MusicBrainz antwortet gerade nicht. BulldogBeats holt die Angaben im Hintergrund nach."}
        with db.writing() as w:
            w.execute("INSERT OR REPLACE INTO mb_cache VALUES(?,?,?)",
                      (key, json.dumps(data, ensure_ascii=False), time.time()))
        return data


# ---------------------------------------------------------------- Interpret

def _pick_artist(name: str, titles: list[str]) -> dict | None:
    res = _mb("artist", query=f'artist:"{name}"', limit=8)
    cands = [a for a in res.get("artists", []) if norm(a.get("name")) == norm(name)
             or any(norm(x.get("name")) == norm(name) for x in a.get("aliases") or [])]
    if not cands:
        return None
    if len(cands) == 1 or not titles:
        return cands[0]
    # Mehrere gleichnamige Interpreten: den nehmen, dessen Alben zur Sammlung passen
    want = {norm(t) for t in titles}
    best, best_hits = cands[0], -1
    for c in cands[:3]:
        rgs = _mb("release-group", artist=c["id"], limit=100).get("release-groups", [])
        hits = sum(1 for g in rgs if norm(g.get("title")) in want)
        if hits > best_hits:
            best, best_hits = c, hits
    return best


def _wiki_titles(relations: list) -> dict:
    """Wikipedia-Artikel (de/en) über die Wikidata-Verknüpfung von MusicBrainz."""
    out = {}
    for rel in relations or []:
        url = (rel.get("url") or {}).get("resource", "")
        if rel.get("type") == "wikidata" and "/wiki/" in url:
            q = url.rsplit("/", 1)[-1]
            try:
                ent = _get(f"{WIKIDATA}/{q}.json")["entities"]
                links = next(iter(ent.values())).get("sitelinks", {})
                for lang in ("de", "en"):
                    if f"{lang}wiki" in links:
                        out[lang] = links[f"{lang}wiki"]["title"]
            except Exception as e:
                log.info("Wikidata %s: %s", q, e)
        elif rel.get("type") == "wikipedia":
            m = re.match(r"https?://(\w+)\.wikipedia\.org/wiki/(.+)$", url)
            if m and m.group(1) in ("de", "en"):
                out.setdefault(m.group(1), urllib.parse.unquote(m.group(2)).replace("_", " "))
    return out


def _wiki_intro(lang: str, title: str) -> dict | None:
    base = WIKIPEDIA.format(lang=lang)
    d = _get(f"{base}/w/api.php", {"action": "query", "prop": "extracts|pageimages", "exintro": 1, "explaintext": 1,
                                    "redirects": 1, "titles": title, "format": "json", "piprop": "original"})
    pages = (d.get("query") or {}).get("pages") or {}
    page = next(iter(pages.values()), None)
    if not page or "missing" in page or not page.get("extract"):
        return None
    text = re.sub(r"\n{3,}", "\n\n", page["extract"]).strip()
    return {"lang": lang, "title": page.get("title", title), "text": text,
            "url": f"https://{lang}.wikipedia.org/wiki/{urllib.parse.quote(page.get('title', title).replace(' ', '_'))}",
            "image": (page.get("original") or {}).get("source")}


def _similar(mbid: str) -> list[dict]:
    try:
        d = _get(LB_SIMILAR, {"artist_mbids": mbid, "algorithm": LB_ALGO})
    except Exception as e:
        log.info("ListenBrainz ähnliche Interpreten: %s", e)
        return []
    rows = d
    while isinstance(rows, list) and rows and isinstance(rows[0], list):
        rows = [x for part in rows for x in part]
    if isinstance(rows, dict):
        rows = rows.get("data") or rows.get("payload") or []
    out, seen = [], set()
    for r in rows if isinstance(rows, list) else []:
        if not isinstance(r, dict) or not r.get("name") or r.get("artist_mbid") == mbid:
            continue
        k = norm(r["name"])
        if k in seen:
            continue
        seen.add(k)
        out.append({"name": r["name"], "mbid": r.get("artist_mbid"), "score": r.get("score")})
    out.sort(key=lambda x: -(x["score"] or 0))
    return out[:24]


def _discography(mbid: str) -> list[dict]:
    groups, offset = [], 0
    while True:
        d = _mb("release-group", artist=mbid, type="album", limit=100, offset=offset)
        part = d.get("release-groups", [])
        groups += part
        offset += len(part)
        if not part or offset >= d.get("release-group-count", 0) or offset >= 300:
            break
    out = []
    for g in groups:
        sec = g.get("secondary-types") or []
        out.append({"id": g["id"], "title": g.get("title"), "year": int(g["first-release-date"][:4])
                    if (g.get("first-release-date") or "")[:4].isdigit() else None,
                    "kind": "studio" if not sec else ", ".join(s.lower() for s in sec)})
    out.sort(key=lambda x: (x["year"] or 9999, x["title"] or ""))
    return out


def artist(name: str, titles: list[str] | None = None) -> dict:
    def build():
        a = _pick_artist(name, titles or [])
        if not a:
            return {"found": False}
        full = _mb(f"artist/{a['id']}", inc="url-rels+genres")
        wiki = _wiki_titles(full.get("relations"))
        bio = None
        for lang in ("de", "en"):
            if lang in wiki:
                try:
                    bio = _wiki_intro(lang, wiki[lang])
                except Exception as e:
                    log.info("Wikipedia %s/%s: %s", lang, wiki[lang], e)
                if bio:
                    break
        life = full.get("life-span") or {}
        return {"found": True, "mbid": a["id"], "name": full.get("name"), "type": full.get("type"),
                "country": full.get("country"), "area": (full.get("area") or {}).get("name"),
                "begin": life.get("begin"), "end": life.get("end"), "disambiguation": full.get("disambiguation"),
                "genres": [g["name"] for g in sorted(full.get("genres") or [], key=lambda g: -g.get("count", 0))][:6],
                "bio": bio, "similar": _similar(a["id"]), "discography": _discography(a["id"])}
    return _cached("artist|" + norm(name), build)


# ---------------------------------------------------------------- Album

CAA = os.environ.get("COVERART_URL", "https://coverartarchive.org").rstrip("/")


def release_tracks(rg_id: str, n_tracks: int) -> dict | None:
    """Die Veröffentlichung einer Album-Gruppe, deren Titelzahl zur eigenen Datei-Sammlung passt."""
    rels = _mb("release", **{"release-group": rg_id}, inc="recordings+artist-credits+media", limit=50).get("releases", [])
    if not rels:
        return None

    def count(r):
        return sum(len(m.get("tracks") or []) for m in r.get("media") or [])

    def key(r):
        caa = r.get("cover-art-archive") or {}
        return (count(r) != n_tracks, r.get("status") not in (None, "Official"), not caa.get("front"),
                abs(count(r) - n_tracks), r.get("date") or "9999")
    r = sorted(rels, key=key)[0]
    tracks = []
    for disc, m in enumerate(r.get("media") or [], 1):
        for t in m.get("tracks") or []:
            ac = t.get("artist-credit") or (t.get("recording") or {}).get("artist-credit") or []
            artist = "".join((c.get("name") or "") + (c.get("joinphrase") or "") for c in ac).strip()
            tracks.append({"disc": disc, "pos": t.get("position"), "title": t.get("title") or (t.get("recording") or {}).get("title"),
                           "artist": artist or None, "length": (t.get("length") or 0) / 1000 or None})
    caa = r.get("cover-art-archive") or {}
    return {"id": r["id"], "date": r.get("date"), "title": r.get("title"), "country": r.get("country"),
            "front": bool(caa.get("front")), "tracks": tracks, "count_match": len(tracks) == n_tracks}


def cover_url(release_id: str | None, rg_id: str, size: int = 1200) -> str:
    return f"{CAA}/release/{release_id}/front-{size}" if release_id else f"{CAA}/release-group/{rg_id}/front-{size}"


def download_cover(release_id: str | None, rg_id: str) -> bytes | None:
    for url in ([cover_url(release_id, rg_id)] if release_id else []) + [cover_url(None, rg_id)]:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = r.read()
                if len(data) > 1000:
                    return data
        except Exception as e:
            log.info("Cover %s: %s", url, e)
    return None


def album(artist_name: str, title: str) -> dict:
    def build():
        various = norm(artist_name) in ("verschiedene interpreten", "various artists", "")
        q = f'releasegroup:"{title}"' + ("" if various else f' AND artist:"{artist_name}"')
        res = _mb("release-group", query=q, limit=10).get("release-groups", [])
        nt = norm(title)
        hits = [g for g in res if norm(g.get("title")) == nt and (g.get("score") or 0) >= 80]
        if not various:
            na = norm(artist_name)
            hits = [g for g in hits if any(norm((c.get("artist") or {}).get("name") or c.get("name")) == na
                                           for c in g.get("artist-credit") or [])] or []
        if not hits:
            return {"found": False}
        # Album vor Single/EP, Studioalbum vor Live/Zusammenstellung
        hits.sort(key=lambda g: (g.get("primary-type") != "Album", bool(g.get("secondary-types")), -(g.get("score") or 0)))
        g = hits[0]
        label = None
        try:
            rels = _mb("release", **{"release-group": g["id"]}, inc="labels", limit=25).get("releases", [])
            rels.sort(key=lambda r: r.get("date") or "9999")
            for r in rels:
                names = [li["label"]["name"] for li in r.get("label-info") or [] if li.get("label")]
                if names:
                    label = names[0]
                    break
        except Exception as e:
            log.info("Label für %s: %s", title, e)
        return {"found": True, "id": g["id"], "title": g.get("title"), "date": g.get("first-release-date"),
                "type": g.get("primary-type"), "secondary": g.get("secondary-types") or [], "label": label,
                "url": f"https://musicbrainz.org/release-group/{g['id']}"}
    return _cached(f"album2|{norm(artist_name)}|{norm(title)}", build)


# ---------------------------------------------------------------- Vorladen im Hintergrund

def _fresh(key: str) -> bool:
    r = db.connect().execute("SELECT data, fetched FROM mb_cache WHERE key=?", (key,)).fetchone()
    if not r:
        return False
    return time.time() - r[1] < (FRESH if json.loads(r[0]).get("found") else RETRY)


def prefetch_loop(start_delay: float = float(os.environ.get("MB_PREFETCH_DELAY", "120")), pause_hours: float = 6) -> None:
    """Holt Interpreten- und Albumangaben für die ganze Sammlung in Ruhe vorab.
    Geöffnete Seiten lesen dann nur noch aus der App-Datenbank und müssen nicht warten."""
    from . import scanner
    time.sleep(start_delay)
    while True:
        try:
            con = db.connect()
            artists = {}
            for a, t in con.execute("SELECT artist, title FROM albums WHERE COALESCE(kind,'') NOT IN ('sampler','single')"):
                if a and not scanner.is_various(a):
                    artists.setdefault(a, []).append(t)
            albums = [(a, t) for a, t in con.execute("SELECT artist, title FROM albums WHERE COALESCE(kind,'') != 'single'")]
            jobs = [("artist|" + norm(a), lambda a=a, ts=ts: artist(a, ts)) for a, ts in artists.items()]
            jobs += [(f"album2|{norm(a)}|{norm(t)}", lambda a=a, t=t: album(a, t)) for a, t in albums]
            todo = [(k, fn) for k, fn in jobs if not _fresh(k)]
            prefetch_state.update(running=True, done=0, total=len(todo))
            log.info("MusicBrainz vorladen: %d von %d Einträgen fehlen oder sind veraltet", len(todo), len(jobs))
            for k, fn in todo:
                try:
                    fn()
                except Exception as e:
                    log.info("Vorladen %s: %s", k, e)
                prefetch_state["done"] += 1
                time.sleep(0.5)
            prefetch_state.update(running=False, last_pass=time.time())
        except Exception as e:
            log.warning("MusicBrainz vorladen: %s", e)
            prefetch_state["running"] = False
        time.sleep(pause_hours * 3600)
