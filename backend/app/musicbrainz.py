"""MusicBrainz, Wikipedia und ListenBrainz: Zusatzwissen zu Interpreten und Alben.

Alles landet nur in der App-Datenbank (Tabelle `mb_cache`), nie in den
Musikdateien. Jede Anfrage wird zwischengespeichert: gefundene Daten 30 Tage,
nicht gefundene 7 Tage. MusicBrainz erlaubt im Schnitt eine Anfrage pro Sekunde.
"""
from __future__ import annotations

import difflib
import json
import logging
import os
import random
import re
import threading
import time
import weakref
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import requests

from . import db, mblokal, verbindungen
from .scanner import norm

log = logging.getLogger("bulldogbeats.mb")

MB = os.environ.get("MUSICBRAINZ_URL", "https://musicbrainz.org/ws/2").rstrip("/")
LB_SIMILAR = os.environ.get("LISTENBRAINZ_SIMILAR_URL", "https://labs.api.listenbrainz.org/similar-artists/json")
LB_ALGO = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30"
WIKIDATA = os.environ.get("WIKIDATA_URL", "https://www.wikidata.org/wiki/Special:EntityData")
WIKIPEDIA = os.environ.get("WIKIPEDIA_URL", "https://{lang}.wikipedia.org")
UA = "BulldogBeats/1.0"
FRESH, RETRY = 30 * 86400, 7 * 86400

_key_locks = weakref.WeakValueDictionary()
_key_locks_guard = threading.Lock()
_refreshing: set[str] = set()
prefetch_state = {"running": False, "done": 0, "total": 0, "last_pass": None}


def _background() -> bool:
    return threading.current_thread().name.startswith("mb-")


_http = requests.Session()  # hält Verbindungen offen (spart je Anfrage den TLS-Aufbau) und lädt komprimiert
_http.headers.update({"User-Agent": UA, "Accept": "application/json"})
_http.mount("https://", requests.adapters.HTTPAdapter(pool_connections=8, pool_maxsize=16))


def _get(url: str, params: dict | None = None, timeout: float = 15):
    start, status = time.monotonic(), 0
    try:
        r = _http.get(url, params=params, timeout=(8, timeout))
        status = r.status_code
        r.raise_for_status()
        return r.json()
    finally:
        verbindungen.record_url(url, status, (time.monotonic() - start) * 1000)


class _Pace:
    """Taktgeber für MusicBrainz: im Schnitt eine Anfrage pro Sekunde, gemessen von Start zu Start.

    Gewartet wird nur auf den nächsten Startplatz, nicht auf die Antwort der vorigen Anfrage; langsame
    Antworten bremsen die Reihe also nicht. Geöffnete Seiten kommen immer vor dem Hintergrund dran."""

    GAP = 1.05
    MAX_OPEN = 4  # höchstens so viele Anfragen gleichzeitig unterwegs

    def __init__(self):
        self._cv = threading.Condition()
        self._next = 0.0
        self._fg = 0
        self._open = 0

    def enter(self, bg: bool, deadline: float | None = None) -> None:
        with self._cv:
            if not bg:
                self._fg += 1
            try:
                while True:
                    now = time.monotonic()
                    if deadline and now >= deadline:
                        raise TimeoutError("MusicBrainz ist gerade zu langsam")
                    wait = self._next - now
                    if wait <= 0 and self._open < self.MAX_OPEN and not (bg and self._fg):
                        self._next = now + self.GAP
                        self._open += 1
                        return
                    self._cv.wait(max(0.02, min(wait if wait > 0 else 0.5, 0.5)))
            finally:
                if not bg:
                    self._fg -= 1
                    self._cv.notify_all()

    def leave(self) -> None:
        with self._cv:
            self._open -= 1
            self._cv.notify_all()

    def slow_down(self, seconds: float) -> None:
        with self._cv:
            self._next = max(self._next, time.monotonic() + seconds)


_pace = _Pace()
FG_LIMIT = 25  # so lange wartet eine geöffnete Seite höchstens (Sekunden)
LOCK_WAIT = 20  # so lange wartet sie, wenn derselbe Eintrag gerade schon geholt wird
MAX_PAUSE = 600  # länger ruht die Reihe nie, egal was die Antwort verlangt


def _mb(path: str, **params):
    """MusicBrainz-Anfrage im erlaubten Takt, mit Wiederholung bei Überlastung."""
    timeout = params.pop("_timeout", 15)  # Alben mit allen Beteiligten brauchen länger
    params["fmt"] = "json"
    bg = _background()
    deadline = None if bg else time.monotonic() + FG_LIMIT
    for attempt in range(12):
        _pace.enter(bg, deadline)
        try:
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("MusicBrainz ist gerade zu langsam")
                timeout = min(timeout, remaining)
            return _get(f"{MB}/{path}", params, timeout)
        except requests.HTTPError as e:
            code = e.response.status_code
            if code not in (429, 502, 503, 504) or attempt == 11:
                raise
            head = e.response.headers
            try:
                pause = min(MAX_PAUSE, max(1.0, float(head.get("Retry-After") or 1)))
            except ValueError:
                pause = 1.0
            if code == 429 or pause > 5 or (code == 503 and head.get("X-RateLimit-Zone", "global") != "global"):
                # Wir selbst waren zu schnell oder sollen länger warten: alle Anfragen anhalten.
                # Nicht bei "global" mit "Retry-After: 1", das schickt MusicBrainz bei jeder Überlastung mit.
                _pace.slow_down(max(pause, 2.0))
        except (requests.ConnectionError, requests.Timeout):
            if attempt >= 2:
                raise
            pause = 1.0
        finally:
            _pace.leave()
        # MusicBrainz insgesamt überlastet ("global"): trifft Anfragen zufällig, bald noch einmal versuchen.
        # Ohne die Reihe zu blockieren: andere Anfragen laufen in dieser Zeit weiter.
        if deadline is not None and time.monotonic() + pause >= deadline:
            raise TimeoutError("MusicBrainz verlangt eine längere Pause")
        # Etwas Zufall, damit Wiederholungen nicht immer wieder denselben überlasteten Moment treffen
        time.sleep(pause + random.random() * (1.5 if bg else 0.6) + (min(3, 0.5 * attempt) if bg else 0))


# ---------------------------------------------------------------- Zwischenspeicher

def _ttl(data):
    if data.get("partial"):
        # Fehlt nur Wikipedia oder ListenBrainz, reicht ein neuer Versuch in ein paar Stunden
        return 300 if "disco" in data.get("missing", ["disco"]) else 6 * 3600
    return FRESH if data.get("found") else RETRY


def _cached(key: str, build):
    """Gespeichertes Ergebnis zurückgeben oder mit `build()` neu holen (einmal je Schlüssel gleichzeitig)."""
    con = db.connect()
    r = con.execute("SELECT data, fetched FROM mb_cache WHERE key=?", (key,)).fetchone()
    if r:
        data = json.loads(r[0])
        age = time.time() - r[1]
        if age < _ttl(data):
            return data
        if not _background():
            # Veraltet: sofort den letzten Stand zeigen und im Hintergrund auffrischen
            with _key_locks_guard:
                if key in _refreshing or len(_refreshing) >= 4:
                    return data
                _refreshing.add(key)

                def refresh():
                    try:
                        _build_and_store(key, build, r)
                    finally:
                        with _key_locks_guard:
                            _refreshing.discard(key)
                threading.Thread(target=refresh, daemon=True, name="mb-refresh").start()
            return data
    return _build_and_store(key, build, r)


PARTS = {"disco": "discography", "bio": "bio", "similar": "similar"}


def _fill_gaps(data: dict, old: dict) -> dict:
    """Was diesmal ausfiel, aus dem vorigen, auch unvollständigen Stand übernehmen."""
    missing = [m for m in data.get("missing", []) if m not in PARTS or m in old.get("missing", []) or not old.get(PARTS[m])]
    for m in data.get("missing", []):
        if m not in missing:
            data[PARTS[m]] = old[PARTS[m]]
    if "missing" in data:
        data.update(missing=missing, partial=bool(missing))
    return data


def _build_and_store(key: str, build, r, force: bool = False):
    with _key_locks_guard:
        lock = _key_locks.setdefault(key, threading.Lock())
    if not lock.acquire(timeout=-1 if _background() else LOCK_WAIT):
        return json.loads(r[0]) if r else {"found": False, "error": "MusicBrainz wird bereits abgefragt. Bitte gleich erneut öffnen."}
    try:
        r = db.connect().execute("SELECT data, fetched FROM mb_cache WHERE key=?", (key,)).fetchone()
        if r:
            cached = json.loads(r[0])
            if not force and time.time() - r[1] < _ttl(cached):
                return cached
        try:
            data = build()
            if force and r and cached.get("found") and not data.get("found"):
                return cached  # neu holen soll nie etwas verschlechtern
            if data.get("partial") and r and cached.get("found"):
                if not cached.get("partial") and not _gaps(cached):
                    return cached
                data = _fill_gaps(data, cached)
        except Exception as e:
            log.warning("MusicBrainz/Wikipedia für %s: %s", key, e)
            if r:
                return json.loads(r[0])
            return {"found": False, "error": "MusicBrainz antwortet gerade nicht. BulldogBeats holt die Angaben im Hintergrund nach."}
        with db.writing() as w:
            w.execute("INSERT OR REPLACE INTO mb_cache VALUES(?,?,?)",
                      (key, json.dumps(data, ensure_ascii=False), time.time()))
        return data
    finally:
        lock.release()


# ---------------------------------------------------------------- Interpret

def _local_artist(name: str, titles: list[str]) -> dict | None:
    """Interpret aus der eigenen Kopie, mit allen Angaben. Bei gleichen Namen zählt, wessen Alben zur Sammlung passen."""
    cands = mblokal.artists(name)
    want = {norm(t) for t in titles or []}
    if len(cands) < 2 or not want:
        return cands[0] if cands else None
    return max(cands, key=lambda c: sum(norm(g["title"]) in want for g in mblokal.groups(c["id"])))


def _pick_artist(name: str, titles: list[str]) -> dict | None:
    if a := _local_artist(name, titles):
        return a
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
    out, failed = {}, None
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
                failed = e
        elif rel.get("type") == "wikipedia":
            m = re.match(r"https?://(\w+)\.wikipedia\.org/wiki/(.+)$", url)
            if m and m.group(1) in ("de", "en"):
                out.setdefault(m.group(1), urllib.parse.unquote(m.group(2)).replace("_", " "))
    if failed and not out:
        raise failed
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


def _bio(relations: list) -> dict | None:
    wiki, failed = _wiki_titles(relations), None
    for lang in ("de", "en"):
        if lang in wiki:
            try:
                bio = _wiki_intro(lang, wiki[lang])
            except Exception as e:
                log.info("Wikipedia %s/%s: %s", lang, wiki[lang], e)
                failed = e
                continue
            if bio:
                return bio
    if failed:
        raise failed
    return None


def _similar(mbid: str) -> list[dict]:
    rows = _get(LB_SIMILAR, {"artist_mbids": mbid, "algorithm": LB_ALGO})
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
    own = mblokal.groups(mbid)
    groups, offset = [g for g in own if g.get("primary-type") == "Album"], 0
    while not own:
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
        full = a if "relations" in a else _mb(f"artist/{a['id']}", inc="url-rels genres")
        # Wikipedia, ListenBrainz und MusicBrainz sind verschiedene Server: gleichzeitig fragen
        with ThreadPoolExecutor(3, thread_name_prefix="mb-teil" if _background() else "seite-teil") as pool:
            jobs = {"bio": pool.submit(_bio, full.get("relations")), "similar": pool.submit(_similar, a["id"]),
                    "disco": pool.submit(_discography, a["id"])}
            got, missing = {"bio": None, "similar": [], "disco": []}, []
            for part, job in jobs.items():
                try:
                    got[part] = job.result()
                except Exception as e:  # ein ausgefallener Dienst soll die übrigen Angaben nicht mitreißen
                    log.info("%s für %s: %s", part, name, e)
                    missing.append(part)
        life = full.get("life-span") or {}
        return {"found": True, "mbid": a["id"], "name": full.get("name"), "type": full.get("type"),
                "country": full.get("country"), "area": (full.get("area") or {}).get("name"),
                "begin": life.get("begin"), "end": life.get("end"), "disambiguation": full.get("disambiguation"),
                "genres": [g["name"] for g in sorted(full.get("genres") or [], key=lambda g: -g.get("count", 0))][:6],
                "bio": got["bio"], "similar": got["similar"], "discography": got["disco"],
                "partial": bool(missing), "missing": missing}
    return _cached("artist|" + norm(name), build)


# ---------------------------------------------------------------- Album

CAA = os.environ.get("COVERART_URL", "https://coverartarchive.org").rstrip("/")


def _releases(rg_id: str) -> tuple[list[dict], str | None]:
    """Alle Veröffentlichungen einer Album-Gruppe in Kurzform und das Label der ältesten.

    Ohne Titellisten: mit ihnen kürzt MusicBrainz die Antwort (bei "Abbey Road" kamen nur 28 von 75)."""
    if own := mblokal.releases(rg_id):
        label = next((r["label"] for r in sorted(own, key=lambda r: r["date"] or "9999") if r["label"]), None)
        return [{k: v for k, v in r.items() if k != "label"} for r in own], label
    rels = _mb("release", **{"release-group": rg_id}, inc="labels media", limit=100).get("releases", [])
    label = None
    for r in sorted(rels, key=lambda r: r.get("date") or "9999"):
        label = next((li["label"]["name"] for li in r.get("label-info") or [] if li.get("label")), None)
        if label:
            break
    return [{"id": r["id"], "date": r.get("date"), "status": r.get("status"),
             "tracks": sum(m.get("track-count") or 0 for m in r.get("media") or []),
             "front": bool((r.get("cover-art-archive") or {}).get("front"))} for r in rels], label


def pick_release(rg_id: str, n_tracks: int, releases: list[dict] | None = None) -> str | None:
    """Kennung der Veröffentlichung, deren Titelzahl am besten zur eigenen Datei-Sammlung passt."""
    rels = releases or _releases(rg_id)[0]
    best = min(rels, default=None, key=lambda r: (r["tracks"] != n_tracks, r["status"] not in (None, "Official"),
                                                  not r["front"], abs(r["tracks"] - n_tracks), r["date"] or "9999"))
    return best and best["id"]


def release_tracks(rg_id: str, n_tracks: int, releases: list[dict] | None = None) -> dict | None:
    """Die passende Veröffentlichung einer Album-Gruppe mit ihren Titeln."""
    rid = pick_release(rg_id, n_tracks, releases)
    if not rid:
        return None
    r = mblokal.release(rg_id, rid) or _mb(f"release/{rid}", inc="recordings artist-credits", _timeout=30)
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


# Wörter, die bei Albumtiteln nichts unterscheiden (Ausgabe, CD-Nummer, Füllwörter)
_NOISE = {"the", "a", "an", "of", "and", "die", "der", "das", "und", "von", "le", "la", "les",
          "vol", "volume", "cd", "disc", "disk", "remastered", "remaster", "deluxe", "edition", "version",
          "expanded", "bonus", "tracks", "digital", "reissue", "anniversary", "special", "limited", "mono", "stereo",
          "album", "lp", "x"}
_ROMAN = {"i": "1", "ii": "2", "iii": "3", "iv": "4", "v": "5", "vi": "6", "vii": "7", "viii": "8", "ix": "9", "x": "10"}
_WORDNUM = {"one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "eins": "1", "zwei": "2", "drei": "3"}


def _artist_tokens(name: str | None) -> set[str]:
    return {t for t in norm(name).split() if t not in ("the", "and", "und", "feat", "featuring", "ft", "with")}


def _title_tokens(title: str | None, artist_name: str = "") -> list[str]:
    """Albumtitel als Wortliste ohne Füllwörter, Ausgabe-Zusätze und den Namen des Interpreten."""
    s = re.sub(r"\b(cd|disc|disk)\s*\d+\b", " ", (title or ""), flags=re.I)
    s = re.sub(r"\s*[\(\[][^\)\]]*(remaster|deluxe|edition|bonus|expanded|anniversary|version|mono|stereo|cd|disc)[^\)\]]*[\)\]]",
               " ", s, flags=re.I)
    s = s.replace("&", " and ").replace("’", "").replace("'", "")
    toks = []
    for t in norm(s).split():
        t = _ROMAN.get(t) or _WORDNUM.get(t) or t
        if t not in _NOISE:
            toks.append(t)
    art = _artist_tokens(artist_name)
    rest = [t for t in toks if t not in art]
    return rest or toks


def _tok_eq(a: str, b: str) -> bool:
    if a == b or a + "s" == b or b + "s" == a:
        return True
    if a.isdigit() or b.isdigit() or min(len(a), len(b)) < 4:
        return False
    return difflib.SequenceMatcher(None, a, b).ratio() >= 0.84  # kleine Schreibfehler, hit/hits, colour/color


def _title_score(local: list[str], other: list[str]) -> float:
    """Ähnlichkeit zweier Wortlisten zwischen 0 und 1 (Reihenfolge egal, kleine Schreibfehler erlaubt)."""
    if not local or not other:
        return 0.0
    rest = list(other)
    same = 0
    for t in local:
        for i, o in enumerate(rest):
            if _tok_eq(t, o):
                same += 1
                del rest[i]
                break
    return same / (len(local) + len(other) - same)


def _parts(title: str | None) -> list[str]:
    """Haupttitel ohne Untertitel ("Manilow Magic: The Best of Barry Manilow" -> "Manilow Magic")."""
    t = title or ""
    out = [t]
    for sep in (":", " - ", " – ", " / ", " (", ", "):
        if sep in t:
            out.append(t.split(sep)[0])
    return [x for x in out if x.strip()]


def _best_score(local_title: str, mb_title: str | None, artist_name: str) -> float:
    best = 0.0
    for i, a in enumerate(_parts(local_title)):
        for j, b in enumerate(_parts(mb_title)):
            sc = _title_score(_title_tokens(a, artist_name), _title_tokens(b, artist_name))
            best = max(best, sc if i == j == 0 else sc * 0.9)
    return best


def _artist_ok(g: dict, artist_name: str) -> bool:
    want = _artist_tokens(artist_name)
    if not want:
        return False
    credits = g.get("artist-credit") or []
    names = []
    for c in credits:
        a = c.get("artist") or {}
        names += [c.get("name"), a.get("name"), a.get("sort-name")]
    names.append("".join((c.get("name") or "") + (c.get("joinphrase") or "") for c in credits))
    for n in filter(None, names):
        have = _artist_tokens(n)
        if have == want or (len(want) >= 2 and want <= have):
            return True
        if difflib.SequenceMatcher(None, " ".join(sorted(want)), " ".join(sorted(have))).ratio() >= 0.88:
            return True
    return False


def _q(s: str) -> str:
    return '"' + (s or "").replace("\\", " ").replace('"', " ") + '"'


def _is_various(name: str) -> bool:
    return norm(name) in ("verschiedene interpreten", "various artists", "")


def _find_release_group(artist_name: str, title: str) -> tuple[dict | None, bool]:
    """Album-Gruppe bei MusicBrainz suchen. Erst genau, dann großzügiger:
    andere Schreibweisen, Füllwörter, Interpret im Titel, CD-Nummern, kleine Tippfehler.
    Gibt (Treffer, ungefähr) zurück."""
    various = _is_various(artist_name)
    if mblokal.ready():
        g, fuzzy = _find_local(artist_name, title, various)
        if g:
            return g, fuzzy
    art = "" if various else f" AND artist:{_q(artist_name)}"
    res = _mb("release-group", query=f"releasegroup:{_q(title)}" + art, limit=10).get("release-groups", [])
    nt = norm(title)
    hits = [g for g in res if norm(g.get("title")) == nt and (g.get("score") or 0) >= 80]
    if not various:
        hits = [g for g in hits if _artist_ok(g, artist_name)]
    if hits:
        # Album vor Single/EP, Studioalbum vor Live/Zusammenstellung
        hits.sort(key=lambda g: (g.get("primary-type") != "Album", bool(g.get("secondary-types")), -(g.get("score") or 0)))
        return hits[0], False

    # Großzügig: nach den einzelnen Wörtern suchen und selbst vergleichen
    local = _title_tokens(title, "" if various else artist_name)
    if not local:
        return None, False
    seen = {g["id"]: g for g in res}
    words = " ".join(local)
    queries = [f"releasegroup:({words})" + art]
    if not various:
        # Tippfehler im Titel oder im Namen des Interpreten
        fuzzy = " ".join(t + "~" if len(t) >= 4 and not t.isdigit() else t for t in local)
        names = " ".join(t + "~" if len(t) >= 4 else t for t in _artist_tokens(artist_name))
        queries.append(f"releasegroup:({fuzzy}) AND artist:({names})")
    failed = None
    for q in queries:
        try:
            for g in _mb("release-group", query=q, limit=40).get("release-groups", []):
                seen.setdefault(g["id"], g)
        except Exception as e:
            log.info("MusicBrainz-Suche %s: %s", q, e)
            code = getattr(getattr(e, "response", None), "status_code", 0)
            if not 400 <= code < 500 or code == 429:
                failed = e
        best = _best_group(seen.values(), artist_name, title, various)
        if best is not None:
            return best, True
    if failed:  # nicht als „nicht gefunden“ merken, wenn die Suche gar nicht zu Ende kam
        raise failed
    return None, False


def _find_local(artist_name: str, title: str, various: bool) -> tuple[dict | None, bool]:
    """Dieselbe Suche in der eigenen Kopie. Ohne Treffer fragt der Aufrufer musicbrainz.org (z. B. ganz neue Alben)."""
    nt = norm(title)
    if various:
        # Nur Sampler: Allerweltstitel wie „Dirty Dancing“ gibt es auch von vielen einzelnen Interpreten
        hits = mblokal.titled(title)
        cands = [] if hits else mblokal.samplers([t for t in _title_tokens(title) if t in nt.split()])
        # Ganzer Titel, nicht nur der Teil vor dem Doppelpunkt: „Dirty Dancing“ ist nicht „Dirty Dancing: Havana Nights“
        cands = [g for g in cands if _title_score(_title_tokens(title), _title_tokens(g["title"])) >= 0.8]
    else:
        cands = [g for a in mblokal.artists(artist_name) for g in mblokal.groups(a["id"])]
        hits = [g for g in cands if norm(g["title"]) == nt]
    if hits:
        hits.sort(key=lambda g: (g.get("primary-type") != "Album", bool(g.get("secondary-types")) and not various, g.get("first-release-date") or "9999"))
        return hits[0], False
    best = _best_group(cands, artist_name, title, various, check=False) if _title_tokens(title, "" if various else artist_name) else None
    return best, best is not None


def _best_group(groups, artist_name: str, title: str, various: bool, check: bool = True) -> dict | None:
    """Das Album, dessen Titel dem gesuchten am ähnlichsten ist, sofern es ähnlich genug ist."""
    local, nt = _title_tokens(title, "" if various else artist_name), norm(title)
    need = 0.8 if various else 0.65
    best, best_key = None, None
    for g in groups:
        if check and not various and not _artist_ok(g, artist_name):
            continue
        sc = _best_score(title, g.get("title"), "" if various else artist_name)
        if various and len(local) < 2 and sc < 1:
            continue
        if sc < need:
            continue
        raw = difflib.SequenceMatcher(None, nt, norm(g.get("title"))).ratio()
        # Name des Interpreten nur halb im Titel ("The Best of Barry") zählt weniger als ganz oder gar nicht
        at = _artist_tokens(artist_name)
        half = 0 < len(at & set(norm(g.get("title")).split())) < len(at)
        key = (round(sc, 2), not half, g.get("primary-type") == "Album", len(g.get("releases") or []), raw)
        if best_key is None or key > best_key:
            best, best_key = g, key
    return best


def _album_out(g: dict, fuzzy: bool, releases: list, label: str | None, partial: bool) -> dict:
    return {"found": True, "id": g["id"], "title": g.get("title"), "date": g.get("first-release-date"),
            "type": g.get("primary-type"), "secondary": g.get("secondary-types") or [], "label": label,
            "releases": releases, "partial": partial, "fuzzy": fuzzy, "url": f"https://musicbrainz.org/release-group/{g['id']}"}


_loading: set[str] = set()


def known(key: str) -> bool:
    """Liegt zu diesem Schlüssel schon ein Ergebnis im Speicher?"""
    return bool(db.connect().execute("SELECT 1 FROM mb_cache WHERE key=?", (key,)).fetchone())


def later(key: str, fn) -> None:
    """`fn` im Hintergrund ausführen, je Schlüssel einmal und höchstens vier zugleich."""
    def run():
        try:
            fn()
        except Exception as e:  # noqa: BLE001
            log.info("Im Hintergrund: %s", e)
        finally:
            with _key_locks_guard:
                _loading.discard(key)
    with _key_locks_guard:
        if key in _loading or len(_loading) >= 4:
            return
        _loading.add(key)
    threading.Thread(target=run, daemon=True, name="mb-later").start()


def album_now(artist_name: str, title: str) -> dict:
    """Albumangaben ohne Warten auf musicbrainz.org: sofort aus Speicher oder eigener Kopie, der Rest folgt im Hintergrund.
    Solange noch etwas nachkommt, steht "pending" dabei."""
    key = album_key(artist_name, title)
    _carry_over(key, f"album2|{norm(artist_name)}|{norm(title)}")
    if not mblokal.ready() or known(key):
        d = album(artist_name, title)
        return {**d, "pending": True} if d.get("partial") else d
    g, fuzzy = _find_local(artist_name, title, _is_various(artist_name))
    if mblokal.full() and g:
        return album(artist_name, title)  # alles steht in der Kopie
    later(key, lambda: album(artist_name, title))
    return {**(_album_out(g, fuzzy, [], None, True) if g else {"found": False}), "pending": True}


def album(artist_name: str, title: str, force: bool = False) -> dict:
    def build():
        # Steht die Nummer des Albums schon fest und fehlen nur die Ausgaben, spart das die Suche
        r = db.connect().execute("SELECT data FROM mb_cache WHERE key=?", (key,)).fetchone()
        old = json.loads(r[0]) if r else {}
        if old.get("found") and old.get("id") and _gaps(old):
            g, fuzzy = {"id": old["id"], "title": old.get("title"), "first-release-date": old.get("date"),
                        "primary-type": old.get("type"), "secondary-types": old.get("secondary")}, old.get("fuzzy", False)
        else:
            g, fuzzy = _find_release_group(artist_name, title)
        if not g:
            return {"found": False}
        releases, label, partial = [], None, False
        try:
            releases, label = _releases(g["id"])
        except Exception as e:
            partial = True
            log.info("Label für %s: %s", title, e)
        return _album_out(g, fuzzy, releases, label, partial)
    key = album_key(artist_name, title)
    _carry_over(key, f"album2|{norm(artist_name)}|{norm(title)}")
    return _build_and_store(key, build, None, force=True) if force else _cached(key, build)


def _carry_over(key: str, old: str) -> None:
    """Treffer der bisherigen, strengen Suche behalten, damit nicht alles neu gefragt werden muss."""
    con = db.connect()
    if con.execute("SELECT 1 FROM mb_cache WHERE key=?", (key,)).fetchone():
        return
    r = con.execute("SELECT data, fetched FROM mb_cache WHERE key=?", (old,)).fetchone()
    if r and json.loads(r[0]).get("found"):
        with db.writing() as w:
            w.execute("INSERT OR IGNORE INTO mb_cache VALUES(?,?,?)", (key, r[0], r[1]))


def album_key(artist_name: str, title: str) -> str:
    # album3: großzügigere Suche – alte "nicht gefunden"-Einträge werden so neu gefragt
    return f"album3|{norm(artist_name)}|{norm(title)}"


def _gaps(d: dict) -> bool:
    """Album gefunden, aber ohne die Angaben zu den Veröffentlichungen (Ausfall oder Eintrag von früher)."""
    return bool("release-group" in (d.get("url") or "") and (d.get("partial") or (not d.get("releases") and "partial" not in d)))


refetch_state = {"running": False, "done": 0, "total": 0, "failed": 0, "since": 0}
_refetch_lock = threading.Lock()


def incomplete_albums() -> list[tuple[str, str]]:
    con, out, seen = db.connect(), [], set()
    data = {k: json.loads(d) for k, d in con.execute("SELECT key, data FROM mb_cache WHERE key LIKE 'album3|%'")}
    for a, t in con.execute("SELECT artist, title FROM albums WHERE COALESCE(kind,'') != 'single'"):
        k = album_key(a, t)
        if k not in seen and _gaps(data.get(k) or {}):
            seen.add(k)
            out.append((a, t))
    return out


def refetch_incomplete() -> bool:
    """Unvollständige eigene Alben in Ruhe neu holen. Alte Angaben bleiben stehen, bis die neuen da sind."""
    with _refetch_lock:
        if refetch_state["running"]:
            return False
        refetch_state.update(running=True, done=0, total=0, failed=0, since=time.time())

    def run():
        try:
            todo = incomplete_albums()
            refetch_state["total"] = len(todo)
            for a, t in todo:
                try:
                    d = album(a, t, force=True)
                    refetch_state["failed"] += bool(d.get("error") or _gaps(d))
                except Exception as e:
                    refetch_state["failed"] += 1
                    log.info("Neu holen %s: %s", t, e)
                refetch_state["done"] += 1
        except Exception as e:
            log.warning("Alben neu holen: %s", e)
        finally:
            refetch_state["running"] = False
    threading.Thread(target=run, daemon=True, name="mb-alben").start()
    return True


# ---------------------------------------------------------------- Vorladen im Hintergrund

def _fresh(key: str) -> bool:
    r = db.connect().execute("SELECT data, fetched FROM mb_cache WHERE key=?", (key,)).fetchone()
    if not r:
        return False
    return time.time() - r[1] < _ttl(json.loads(r[0]))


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
            jobs += [(album_key(a, t), lambda a=a, t=t: album(a, t)) for a, t in albums]
            for a, t in albums:
                _carry_over(album_key(a, t), f"album2|{norm(a)}|{norm(t)}")
            todo = [(k, fn) for k, fn in jobs if not _fresh(k)]
            prefetch_state.update(running=True, done=0, total=len(todo))
            failed = 0
            log.info("MusicBrainz vorladen: %d von %d Einträgen fehlen oder sind veraltet", len(todo), len(jobs))
            for k, fn in todo:
                try:
                    d = fn()
                    failed += bool(d.get("error") or (d.get("partial") and _ttl(d) == 300))
                except Exception as e:
                    failed += 1
                    log.info("Vorladen %s: %s", k, e)
                prefetch_state["done"] += 1
            prefetch_state.update(running=False, last_pass=time.time())
        except Exception as e:
            log.warning("MusicBrainz vorladen: %s", e)
            prefetch_state["running"] = False
            failed = 1
        # War MusicBrainz zwischendurch gestört, das Fehlende bald nachholen statt erst in sechs Stunden
        time.sleep(900 if failed else pause_hours * 3600)
