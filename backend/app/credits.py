"""Mitwirkende und Fassungen: wer an einem Lied beteiligt war, wer es zuerst aufgenommen hat
und welche anderen Fassungen in der Sammlung liegen.

Quellen: MusicBrainz (Beteiligte an Aufnahme, Album und Komposition) und die Tags der Dateien
(Komponist, Texter, Produzent …). Alles steht nur in der App-Datenbank. Die Antworten von
MusicBrainz liegen in `mb_cache`; die Tabellen `credits`, `track_mb` und `track_works` sind
daraus abgeleitet und hängen am Dateipfad, weil Titel-Nummern neu vergeben werden können.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

from fastapi import FastAPI, HTTPException

from . import db, mblokal, musicbrainz as mb
from .scanner import is_various, norm

log = logging.getLogger("bulldogbeats.credits")

RETRY_MISS, RETRY_HIT = 30 * 86400, 120 * 86400
RELS = "artist-credits+artist-rels+work-rels+work-level-rels"
WORK_PAGES = 10  # höchstens 1.000 Aufnahmen je Komposition durchsehen
state = {"running": False, "done": 0, "total": 0, "last_pass": None}

# ---------------------------------------------------------------- Rollen auf Deutsch

GROUPS = [("autor", "Komposition und Text"), ("gesang", "Gesang"), ("musik", "Musiker"),
          ("leitung", "Arrangement und Leitung"), ("produktion", "Produktion"), ("technik", "Aufnahme und Mischung")]
_GROUP_ORDER = {g: i for i, (g, _) in enumerate(GROUPS)}

_ROLES = {
    "composer": ("autor", "Musik"), "lyricist": ("autor", "Text"), "writer": ("autor", "Musik und Text"),
    "librettist": ("autor", "Libretto"), "translator": ("autor", "Übersetzung"),
    "performer": ("musik", "Mitwirkung"), "instrument": ("musik", "Instrument"),
    "performing orchestra": ("musik", "Orchester"), "programming": ("musik", "Programmierung"),
    "vocal": ("gesang", "Gesang"),
    "arranger": ("leitung", "Arrangement"), "instrument arranger": ("leitung", "Arrangement"),
    "vocal arranger": ("leitung", "Gesangsarrangement"), "orchestrator": ("leitung", "Orchestrierung"),
    "conductor": ("leitung", "Dirigent"), "chorus master": ("leitung", "Chorleitung"),
    "concertmaster": ("leitung", "Konzertmeister"),
    "producer": ("produktion", "Produzent"), "remixer": ("produktion", "Remix"), "compiler": ("produktion", "Zusammenstellung"),
    "mix-DJ": ("produktion", "DJ-Mix"),
    "engineer": ("technik", "Toningenieur"), "audio": ("technik", "Toningenieur"), "sound": ("technik", "Ton"),
    "recording": ("technik", "Aufnahme"), "mix": ("technik", "Mischung"), "mastering": ("technik", "Mastering"),
    "balance": ("technik", "Balance"), "editor": ("technik", "Schnitt"),
}
_QUALIFIERS = {"additional", "guest", "solo", "co", "assistant", "associate", "executive", "task", "minor", "time"}
_WORDS = {
    "lead vocals": "Hauptgesang", "background vocals": "Hintergrundgesang", "choir vocals": "Chor", "other vocals": "Gesang",
    "spoken vocals": "Sprecher", "guitar": "Gitarre", "electric guitar": "E-Gitarre", "acoustic guitar": "Akustikgitarre",
    "classical guitar": "Konzertgitarre", "slide guitar": "Slide-Gitarre", "steel guitar": "Steel-Gitarre", "pedal steel guitar": "Pedal-Steel-Gitarre",
    "bass guitar": "Bass", "electric bass guitar": "E-Bass", "acoustic bass guitar": "Akustikbass", "bass": "Bass", "double bass": "Kontrabass",
    "drums": "Schlagzeug", "drums (drum set)": "Schlagzeug", "drum machine": "Drumcomputer", "percussion": "Percussion", "membranophone": "Trommel",
    "keyboard": "Keyboard", "piano": "Klavier", "electric piano": "E-Piano", "Rhodes piano": "Rhodes-Piano", "organ": "Orgel",
    "Hammond organ": "Hammondorgel", "synthesizer": "Synthesizer", "strings": "Streicher", "violin": "Geige", "viola": "Bratsche",
    "cello": "Cello", "violoncello": "Cello", "harp": "Harfe", "flute": "Flöte", "clarinet": "Klarinette", "oboe": "Oboe",
    "saxophone": "Saxofon", "alto saxophone": "Altsaxofon", "tenor saxophone": "Tenorsaxofon", "soprano saxophone": "Sopransaxofon",
    "baritone saxophone": "Baritonsaxofon", "trumpet": "Trompete", "trombone": "Posaune", "flugelhorn": "Flügelhorn", "horn": "Horn",
    "French horn": "Waldhorn", "brass": "Bläser", "wind instruments": "Bläser", "harmonica": "Mundharmonika", "accordion": "Akkordeon",
    "banjo": "Banjo", "mandolin": "Mandoline", "ukulele": "Ukulele", "tambourine": "Tamburin", "handclaps": "Klatschen", "bells": "Glocken",
    "vibraphone": "Vibrafon", "other instruments": "weitere Instrumente", "orchestra": "Orchester", "turntable": "Plattenspieler",
}


def _role(kind: str, attrs: list[str]) -> tuple[str, str] | None:
    """Rolle von MusicBrainz als (Gruppe, deutsche Bezeichnung); None für Rollen ohne Bezug zur Musik."""
    base = _ROLES.get(kind)
    if not base:
        return None
    grp, label = base
    quals = {a for a in attrs if a in _QUALIFIERS}
    words = [_WORDS.get(a, a) for a in attrs if a not in _QUALIFIERS]
    if kind in ("instrument", "vocal") and words:
        label = ", ".join(dict.fromkeys(words))
    elif kind == "instrument arranger" and words:
        label = f"Arrangement ({', '.join(dict.fromkeys(words))})"
    if kind == "producer":
        label = "Ausführender Produzent" if "executive" in quals else "Koproduzent" if "co" in quals else label
    if "assistant" in quals:
        label += " (Assistenz)"
    if "guest" in quals:
        label += " (Gast)"
    if "additional" in quals:
        label += " (zusätzlich)"
    return grp, label


def _people(relations: list | None) -> list[list]:
    """Personen aus einer Beziehungsliste: [Rolle, [Zusätze], Name, MBID]."""
    out = []
    for r in relations or []:
        a = r.get("artist")
        if r.get("target-type") != "artist" or not a or r.get("type") not in _ROLES:
            continue
        name = a.get("name") or ""
        if name.startswith("["):  # [unknown], [no artist] …
            if name != "[traditional]":
                continue
            name = "Traditionell"
        out.append([r["type"], r.get("attributes") or [], name, a.get("id")])
    return out


def _recording(rec: dict) -> dict:
    """Aufnahme auf das Nötige eindampfen: Beteiligte und Kompositionen."""
    works = []
    for r in rec.get("relations") or []:
        w = r.get("work")
        if r.get("target-type") != "work" or not w:
            continue
        # "other version": die frühere Fassung zeigt vorwärts auf die spätere, von der Bearbeitung aus also rückwärts
        based = [{"id": x["work"]["id"], "title": x["work"].get("title"), "attrs": x.get("attributes") or []}
                 for x in w.get("relations") or []
                 if x.get("target-type") == "work" and x.get("work") and x.get("type") == "other version" and x.get("direction") == "backward"]
        works.append({"id": w["id"], "title": w.get("title"), "attrs": r.get("attributes") or [],
                      "people": _people(w.get("relations")), "based": based})
    return {"rec": rec["id"], "people": _people(rec.get("relations")), "works": works}


# ---------------------------------------------------------------- Titel vergleichen

_TAIL = re.compile(r"\s*[\(\[][^\)\]]*\b(remaster\w*|version|edit|mix|mono|stereo|single|album|radio|original|bonus|explicit|live|feat\.?|ft\.?|featuring|with|mit|\d{4})\b[^\)\]]*[\)\]]", re.I)
_DASH = re.compile(r"\s+[-–]\s+[^-–]*\b(remaster\w*|version|edit|mix|mono|stereo|single|radio)\b.*$", re.I)
_FEAT = re.compile(r"\s*[\(\[]?\b(?:feat\.?|ft\.|featuring)\s.*$", re.I)
_LIVE = re.compile(r"\blive\b", re.I)
_JOINED = re.compile(r"\s+(?:&|und|and|x|with|mit|vs\.?)\s+|[/;,]\s*", re.I)


def core_title(t: str | None) -> str:
    s = _FEAT.sub("", _DASH.sub("", _TAIL.sub("", t or ""))).strip()
    return s or (t or "")


def title_key(t: str | None) -> str:
    """Schlüssel, unter dem die eigene MusicBrainz-Kopie eine Aufnahme führt: gleich, wenn `same_song` gilt."""
    return norm(core_title(t)).replace(" ", "")


def same_song(a: str | None, b: str | None) -> bool:
    x, y = norm(core_title(a)), norm(core_title(b))
    if not x or not y:
        return norm(a) == norm(b) != ""
    return x == y or x.replace(" ", "") == y.replace(" ", "")


def _near_song(a: str | None, b: str | None) -> bool:
    return same_song(a, b) or mb._title_score(norm(core_title(a)).split(), norm(core_title(b)).split()) >= 0.6


def _len_gap(a: float | None, b: float | None) -> float:
    return abs(a - b) if a and b else 8.0


def _match(t: dict, songs: list[dict], various: bool) -> dict | None:
    """Der Titel einer MusicBrainz-Veröffentlichung, der zur eigenen Datei gehört."""
    best, best_key = None, None
    for s in songs:
        here = (s["disc"], s["pos"]) == (t["disc"] or 1, t["track"])
        if not (_near_song(t["title"], s["title"]) if here else same_song(t["title"], s["title"])):
            continue
        if not here and bool(_LIVE.search(t["title"] or "")) != bool(_LIVE.search(s["title"] or "")):
            continue
        gap = _len_gap(t["duration"], s["length"])
        if gap > 25 or (various and s.get("credit") and not mb._artist_ok({"artist-credit": s["credit"]}, _main_artist(t["artist"]))):
            continue
        key = (not here, gap)
        if best_key is None or key < best_key:
            best, best_key = s, key
    return best


def _main_artist(a: str | None) -> str:
    return _FEAT.sub("", a or "").strip()


# ---------------------------------------------------------------- MusicBrainz

def _release(rg: str, n: int, releases: list | None = None) -> dict:
    """Beteiligte und Kompositionen aller Titel eines Albums (eine Anfrage, wenn die Veröffentlichungen bekannt sind)."""
    def build():
        rid = mb.pick_release(rg, n, releases)
        if not rid:
            return {"found": False}
        d = mblokal.release(rg, rid) or mb._mb(f"release/{rid}", inc=f"recordings+recording-level-rels+{RELS}".replace("+", " "), _timeout=45)
        songs = []
        for disc, m in enumerate(d.get("media") or [], 1):
            for t in m.get("tracks") or []:
                rec = t.get("recording") or {}
                if not rec.get("id"):
                    continue
                credit = [{"name": c.get("name"), "joinphrase": c.get("joinphrase"),
                           "artist": {k: (c.get("artist") or {}).get(k) for k in ("name", "sort-name")}}
                          for c in t.get("artist-credit") or rec.get("artist-credit") or []]
                songs.append({"disc": disc, "pos": t.get("position"), "title": t.get("title") or rec.get("title"),
                              "length": (t.get("length") or rec.get("length") or 0) / 1000 or None, "credit": credit, **_recording(rec)})
        return {"found": True, "id": rid, "people": _people(d.get("relations")), "songs": songs}
    return mb._cached(f"relcred1|{rg}|{n}", build)


def _song(artist: str, title: str, duration: float | None) -> dict:
    """Ein einzelnes Lied bei MusicBrainz suchen (Sampler, Einzeltitel, Spotify-Titel)."""
    names = list(dict.fromkeys(n for n in (_main_artist(artist), (artist or "").split(", ")[0].strip()) if n))
    live = bool(_LIVE.search(title or ""))

    def own() -> dict | None:
        """In der eigenen Kopie suchen, nach denselben Regeln wie im Internet."""
        for name in dict.fromkeys(names + [p.strip() for n in names for p in _JOINED.split(n) if p.strip()]):
            cands = [((0 if gap <= 5 else 1 if gap <= 20 else 2), r["first-release-date"] or "9999", gap, r["n"])
                     for r in mblokal.songs(name, title_key(title)) if r["live"] == live
                     for gap in [_len_gap(duration, (r["length"] or 0) / 1000 or None)]]
            first = None
            for _, _, _, n in sorted(cands)[:20]:
                song = _recording(mblokal.recording(n))
                first = first or song
                if song["people"] or song["works"]:
                    return {"found": True, **song}
            if first:
                return {"found": True, **first}
        return None

    def build():
        if hit := own():
            return hit
        cands = []
        for name in names:
            res = mb._mb("recording", query=f"recording:{mb._q(core_title(title))} AND artist:{mb._q(name)}", limit=40)
            for r in res.get("recordings") or []:
                if r.get("video") or not same_song(title, r.get("title")) or not mb._artist_ok(r, name):
                    continue
                if live != bool(_LIVE.search(f"{r.get('title')} {r.get('disambiguation') or ''}")):
                    continue
                gap = _len_gap(duration, (r.get("length") or 0) / 1000 or None)
                cands.append(((0 if gap <= 5 else 1 if gap <= 20 else 2), r.get("first-release-date") or "9999", gap, r["id"]))
            if cands:
                break
        first = None
        for _, _, _, rid in sorted(cands)[:3]:
            # Nicht jede Aufnahme ist gepflegt: die erste mit Angaben zählt
            song = _recording(mb._mb(f"recording/{rid}", inc=RELS.replace("+", " ")))
            first = first or song
            if song["people"] or song["works"]:
                return {"found": True, **song}
        return {"found": True, **first} if first else {"found": False}
    bucket = round(duration / 20) if duration else 0
    key = f"song1|{norm(artist)}|{norm(title)}|{bucket}"
    if mblokal.full() and not mb._background() and not mb.known(key):
        # Nicht warten: was die Kopie nicht kennt, sucht ein Hintergrund-Thread im Internet
        hit = own()
        if not hit:
            mb.later(key, lambda: mb._cached(key, build))
            return {"found": False, "pending": True, "error": PENDING}
    return mb._cached(key, build)


PENDING = "Nicht in deiner MusicBrainz-Kopie. BulldogBeats sucht im Hintergrund im Internet weiter."


def work(wid: str) -> dict:
    """Alle bekannten Fassungen einer Komposition, die älteste zuerst (je Interpret eine)."""
    def build():
        recs, total = mblokal.versions(wid) or ([], 0)
        for page in range(0 if recs else WORK_PAGES):
            d = mb._mb("recording", work=wid, inc="artist-credits work-rels", limit=100, offset=page * 100, _timeout=45)
            part = d.get("recordings") or []
            total = d.get("recording-count") or len(recs) + len(part)
            recs += part
            if not part or len(recs) >= total:
                break
        by_artist: dict[str, dict] = {}
        for r in recs:
            attrs = [a for x in r.get("relations") or [] if (x.get("work") or {}).get("id") == wid for a in x.get("attributes") or []]
            if r.get("video") or {"medley", "partial"} & set(attrs):
                continue
            name = "".join((c.get("name") or "") + (c.get("joinphrase") or "") for c in r.get("artist-credit") or []).strip()
            if not name or name.startswith("["):  # [unknown] …
                continue
            e = {"artist": name, "title": r.get("title"), "date": r.get("first-release-date") or "", "cover": "cover" in attrs}
            old = by_artist.get(norm(name))
            if not old or (e["date"] or "9999") < (old["date"] or "9999"):
                by_artist[norm(name)] = {**e, "cover": e["cover"] and (old or e)["cover"]}
            else:
                old["cover"] = old["cover"] and e["cover"]
        out = sorted(by_artist.values(), key=lambda e: (e["date"] or "9999", e["cover"]))
        dated = [e for e in out if e["date"]]
        original = next((e for e in dated if not e["cover"]), dated[0] if dated else None)
        return {"found": bool(out), "original": original, "versions": out[:400], "artists": len(out),
                "recordings": total, "complete": len(recs) >= total}
    return mb._cached(f"work1|{wid}", build)


# ---------------------------------------------------------------- Ablegen

def _tracks(where: str, args: tuple) -> list[dict]:
    """Titel mit den Angaben, die die App zeigt (von MusicBrainz übernommene Titel eingerechnet)."""
    con = db.connect()
    rows = [dict(r) for r in con.execute(f"SELECT * FROM tracks WHERE {where}", args)]
    over, ids = {}, {r["album_id"] for r in rows}
    for aid, data in con.execute("SELECT album_id, data FROM album_mb"):
        if aid in ids:
            over.update(json.loads(data).get("tracks") or {})
    for r in rows:
        fix = over.get(str(r["id"]))
        if fix:
            r.update({k: fix[k] for k in ("title", "artist", "track", "disc") if fix.get(k)})
        r["sig"] = "|".join(norm(r[k]) for k in ("artist", "title", "album"))
    return rows


def _open(rows: list[dict]) -> list[dict]:
    """Titel, die noch nicht (oder vor langer Zeit) nachgeschlagen wurden oder seitdem umbenannt sind."""
    con, now, out = db.connect(), time.time(), []
    if len(rows) > 200:  # ganze Sammlung: einmal alles lesen statt je Titel zu fragen
        known = {m["path"]: m for m in con.execute("SELECT path, sig, recording, fetched FROM track_mb")}
        look = known.get
    else:
        look = lambda p: con.execute("SELECT sig, recording, fetched FROM track_mb WHERE path=?", (p,)).fetchone()  # noqa: E731
    for r in rows:
        m = look(r["path"])
        if not m or m["sig"] != r["sig"] or now - m["fetched"] > (RETRY_HIT if m["recording"] else RETRY_MISS):
            out.append(r)
    return out


def _store(items: list[tuple[dict, dict | None, list]]) -> None:
    """Ergebnis je Titel ablegen: (Titel, Lied oder None, Beteiligte am ganzen Album)."""
    now = time.time()
    with db.writing() as w:
        for t, song, album_people in items:
            p = t["path"]
            w.execute("DELETE FROM credits WHERE path=? AND src='mb'", (p,))
            w.execute("DELETE FROM track_works WHERE path=?", (p,))
            w.execute("INSERT OR REPLACE INTO track_mb VALUES(?,?,?,?)", (p, t["sig"], song and song["rec"], now))
            if not song:
                continue
            _insert(w, p, song, album_people)
            for x in song["works"]:
                w.execute("INSERT OR IGNORE INTO track_works VALUES(?,?,?)", (p, x["id"], "eigen"))
                for b in x["based"]:
                    w.execute("INSERT OR IGNORE INTO track_works VALUES(?,?,?)", (p, b["id"], "vorlage"))


def _lines(song: dict, album_people: list) -> list[tuple]:
    """(Name, MBID, Gruppe, Rolle, ganzes Album?) ohne Dopplungen."""
    out: dict[tuple, tuple] = {}
    src = [(x, 0) for x in song["people"]] + [(x, 0) for wk in song["works"] for x in wk["people"]] + [(x, 1) for x in album_people]
    for (kind, attrs, name, mbid), whole in src:
        role = _role(kind, attrs)
        if role:
            out.setdefault((mbid or norm(name), role), (name, mbid, *role, whole))
    return list(out.values())


def _insert(w, path: str, song: dict, album_people: list) -> None:
    w.executemany("INSERT INTO credits(path, name, nkey, mbid, grp, role, whole, src) VALUES(?,?,?,?,?,?,?,'mb')",
                  [(path, name, norm(name), mbid, grp, role, whole) for name, mbid, grp, role, whole in _lines(song, album_people)])


def sync_album(aid: str) -> str | None:
    """Offene Titel eines Albums über die passende Veröffentlichung nachschlagen. Gibt eine Fehlermeldung zurück oder None."""
    a = db.connect().execute("SELECT artist, title, kind, track_count FROM albums WHERE id=?", (aid,)).fetchone()
    if not a or a["kind"] == "single":
        return None
    todo = _open(_tracks("album_id=?", (aid,)))
    if not todo:
        return None
    info = mb.album(a["artist"], a["title"])
    if not info.get("found"):
        return info.get("error")
    rel = _release(info["id"], a["track_count"], info.get("releases"))
    if not rel.get("found"):
        return rel.get("error")
    hits = [(t, s, rel["people"]) for t in todo if (s := _match(t, rel["songs"], is_various(a["artist"])))]
    if hits:
        _store(hits)
    return None


def sync_track(t: dict) -> str | None:
    song = _song(t["artist"], t["title"], t["duration"])
    if song.get("error"):
        return song["error"]
    _store([(t, song if song.get("found") else None, [])])
    return None


def sync_tags(w) -> None:
    """Nach dem Einlesen: Komponist, Texter usw. aus den Datei-Tags übernehmen und Einträge gelöschter Dateien entfernen."""
    for table in ("credits", "track_mb", "track_works"):
        w.execute(f"DELETE FROM {table} WHERE path NOT IN (SELECT path FROM tracks)")
    w.execute("DELETE FROM credits WHERE src='tag'")
    rows = []
    for path, people in w.execute("SELECT path, people FROM tracks WHERE people IS NOT NULL").fetchall():
        for kind, attrs, name in json.loads(people):
            role = _role(kind, attrs)
            if role and norm(name):
                rows.append((path, name, norm(name), *role))
    w.executemany("INSERT INTO credits(path, name, nkey, grp, role, whole, src) VALUES(?,?,?,?,?,0,'tag')", rows)


# ---------------------------------------------------------------- Hintergrund

WORKERS = 3  # der Takt (eine Anfrage pro Sekunde) gilt trotzdem; so bleibt er auch bei langsamen Antworten voll


def loop(start_delay: float = 300, pause: float = 1800) -> None:
    """Schlägt nach und nach die ganze Sammlung nach. Geöffnete Seiten haben bei MusicBrainz immer Vorrang."""
    time.sleep(start_delay)
    while True:
        done = False
        try:
            done = _pass()
        except Exception as e:  # noqa: BLE001
            log.warning("Mitwirkende nachschlagen: %s", e)
        state["running"] = False
        time.sleep(pause if done else 300)


def _pass() -> bool:
    """Ein Durchgang. False, wenn MusicBrainz gestört war (dann bald weiter)."""
    todo = _open(_tracks("1=1", ()))
    state.update(running=True, done=0, total=len(todo))
    if not todo:
        state["last_pass"] = time.time()
        return True
    log.info("Mitwirkende: %d Titel nachzuschlagen", len(todo))
    lock, fails = threading.Lock(), 0

    def step(fn, arg) -> None:
        nonlocal fails
        try:
            err = fn(arg)
        except Exception as e:  # noqa: BLE001
            err = str(e)
            log.info("Mitwirkende: %s", e)
        with lock:
            fails = fails + 1 if err else 0

    def album(item) -> None:
        aid, before = item
        if fails >= 8:
            return
        step(sync_album, aid)
        n = len(before) - len(_open(before))
        with lock:
            state["done"] += n

    def track(t) -> None:
        # Vor jedem Titel frisch prüfen: er kann inzwischen erledigt, umbenannt oder gelöscht sein
        if fails >= 8:
            return
        now = _tracks("path=?", (t["path"],))
        if not now or not _open(now):
            return
        step(sync_track, now[0])
        with lock:
            state["done"] += 1

    by_album: dict[str, list] = {}
    for t in todo:
        by_album.setdefault(t["album_id"], []).append(t)
    with ThreadPoolExecutor(WORKERS, thread_name_prefix="mb-credits") as pool:
        list(pool.map(album, by_album.items()))
        if fails < 8:
            list(pool.map(track, todo))
    if fails >= 8:
        return False
    state["last_pass"] = time.time()
    return True


# ---------------------------------------------------------------- Ausgabe

def _grouped(rows: list) -> list[dict]:
    """Beteiligte nach Gruppen, je Person alle Rollen. Tags zählen nur, wo MusicBrainz die Person nicht schon nennt."""
    seen = {(r["nkey"], r["grp"]) for r in rows if r["src"] == "mb"}
    groups: dict[str, dict] = {}
    for r in rows:
        if r["src"] == "tag" and (r["nkey"], r["grp"]) in seen:
            continue
        p = groups.setdefault(r["grp"], {}).setdefault(r["mbid"] or r["nkey"], {"name": r["name"], "mbid": r["mbid"], "roles": Counter(), "paths": set()})
        p["roles"][r["role"]] += 1
        p["paths"].add(r["path"])
    return [{"id": g, "label": label, "people": [{"name": p["name"], "mbid": p["mbid"], "roles": [x for x, _ in p["roles"].most_common()], "tracks": len(p["paths"])}
                                                 for p in sorted(groups[g].values(), key=lambda p: -len(p["paths"]))]}
            for g, label in GROUPS if g in groups]


def _in(col: str, values: list) -> str:
    return f"{col} IN ({','.join('?' * len(values))})"


def _own_versions(works: list[str], me: dict, track_out) -> list[dict]:
    """Andere Aufnahmen derselben Komposition in der Sammlung (dieselbe Aufnahme auf einem Sampler zählt nicht)."""
    if not works:
        return []
    con = db.connect()
    rows = con.execute(
        "SELECT DISTINCT t.*, m.recording FROM track_works w JOIN tracks t ON t.path=w.path LEFT JOIN track_mb m ON m.path=t.path "
        f"WHERE {_in('w.work', works)} ORDER BY COALESCE(t.year, 9999), t.format", works).fetchall()
    out, seen = [], []
    for r in rows:
        same = lambda o: (o["recording"] and o["recording"] == r["recording"]) or (  # noqa: E731
            norm(_main_artist(o["artist"])) == norm(_main_artist(r["artist"])) and _len_gap(o["duration"], r["duration"]) <= 4)
        if r["path"] == me.get("path") or same(me) or any(same(o) for o in seen):
            continue
        seen.append(r)
        out.append(track_out(r))
    return out


def _brief(r) -> dict:
    return {k: r[k] for k in ("id", "title", "artist", "album", "album_id", "disc", "track", "format", "duration", "year",
                              "bitrate", "samplerate", "bitdepth")}


def _best_files(rows: list) -> list:
    """Liegt ein Titel als FLAC und MP3 vor, nur die FLAC-Fassung."""
    out: dict[tuple, object] = {}
    for r in sorted(rows, key=lambda r: r["format"]):  # FLAC vor MP3
        out.setdefault((r["album_id"], r["disc"] or 1, r["track"], norm(r["title"])), r)
    return sorted(out.values(), key=lambda r: (r["year"] or 9999, norm(r["album"]), r["disc"] or 1, r["track"] or 999))


def _person_where(name: str, mbid: str | None) -> tuple[str, tuple]:
    return ("(c.mbid=? OR (c.mbid IS NULL AND c.nkey=?))", (mbid, norm(name))) if mbid else ("c.nkey=?", (norm(name),))


def routes(app: FastAPI, track_out=_brief) -> None:
    @app.get("/api/album/{aid}/credits")
    def album_credits(aid: str):
        """Beteiligte am Album. Fehlt noch etwas, wird die passende Veröffentlichung sofort nachgeschlagen."""
        rows = _tracks("album_id=?", (aid,))
        if not rows:
            raise HTTPException(404, "Album nicht gefunden")
        error = sync_album(aid)
        paths = [r["path"] for r in rows]
        got = db.connect().execute("SELECT c.* FROM credits c JOIN tracks t ON t.path=c.path WHERE t.album_id=? ORDER BY c.rowid", (aid,)).fetchall()
        return {"groups": _grouped(got), "tracks": len(paths), "open": len(_open(rows)), "error": error}

    @app.get("/api/song")
    def song(track: int | None = None, artist: str = "", title: str = "", duration: float = 0):
        """Beteiligte, Komposition und eigene Fassungen eines Liedes: eigene Datei (track) oder Spotify-Titel."""
        con = db.connect()
        error = None
        if track is not None:
            rows = _tracks("id=?", (track,))
            if not rows:
                raise HTTPException(404, "Titel nicht gefunden")
            t = rows[0]
            if _open([t]):
                error = sync_album(t["album_id"])
                if _open([t]):
                    error = sync_track(t)
            lines = con.execute("SELECT * FROM credits WHERE path=? ORDER BY rowid", (t["path"],)).fetchall()
            m = con.execute("SELECT recording FROM track_mb WHERE path=?", (t["path"],)).fetchone()
            t["recording"] = m["recording"] if m else None
            ids = con.execute("SELECT work, how FROM track_works WHERE path=?", (t["path"],)).fetchall()
        else:
            if not artist or not title:
                raise HTTPException(400, "Interpret und Titel angeben")
            t = {"artist": artist, "title": title, "duration": duration or None}
            s = _song(artist, title, duration or None)
            error = s.get("error")
            s = s if s.get("found") else {"rec": None, "people": [], "works": []}
            t["recording"] = s["rec"]
            lines = [{"path": "", "name": n, "nkey": norm(n), "mbid": i, "grp": g, "role": r, "src": "mb"} for n, i, g, r, _ in _lines(s, [])]
            ids = [{"work": w["id"], "how": "eigen"} for w in s["works"]] + [{"work": b["id"], "how": "vorlage"} for w in s["works"] for b in w["based"]]
        return {"groups": _grouped(lines), "recording": t["recording"], "error": error, "pending": error == PENDING,
                "works": [w["work"] for w in ids if w["how"] == "eigen"], "based": [w["work"] for w in ids if w["how"] == "vorlage"],
                "versions": _own_versions([w["work"] for w in ids], t, track_out)}

    @app.get("/api/work/{wid}")
    def work_info(wid: str):
        if not re.fullmatch(r"[0-9a-f-]{36}", wid):
            raise HTTPException(400, "Ungültige Kennung")
        return work(wid)

    @app.get("/api/person")
    def person(name: str, mbid: str | None = None):
        """Alles in der Sammlung, woran jemand beteiligt war, mit den Rollen je Titel."""
        where, args = _person_where(name, mbid)
        rows = db.connect().execute(
            f"SELECT t.*, c.name AS person, c.grp, c.role, c.whole, c.src FROM credits c JOIN tracks t ON t.path=c.path WHERE {where}", args).fetchall()
        known = {(r["id"], r["grp"]) for r in rows if r["src"] == "mb"}
        roles: dict[int, dict] = {}
        for r in rows:
            e = roles.setdefault(r["id"], {"row": r, "groups": {}})
            if not (r["src"] == "tag" and (r["id"], r["grp"]) in known):
                e["groups"].setdefault(r["grp"], []).append(r["role"])
        best = _best_files([e["row"] for e in roles.values()])
        names = Counter(r["person"] for r in rows)
        labels = dict(GROUPS)
        tracks = [{**track_out(r), "groups": sorted(roles[r["id"]]["groups"], key=lambda g: _GROUP_ORDER[g]),
                   "roles": list(dict.fromkeys(x for g in sorted(roles[r["id"]]["groups"], key=lambda g: _GROUP_ORDER[g]) for x in roles[r["id"]]["groups"][g]))} for r in best]
        count = Counter(g for t in tracks for g in t["groups"])
        return {"name": names.most_common(1)[0][0] if names else name, "mbid": mbid, "tracks": tracks,
                "albums": list(dict.fromkeys(t["album_id"] for t in tracks)),
                "groups": [{"id": g, "label": labels[g], "tracks": count[g]} for g, _ in GROUPS if count[g]]}

    @app.get("/api/people")
    def people(q: str = "", group: str = "", limit: int = 120):
        """Beteiligte nach Zahl der Titel, wahlweise gefiltert nach Name und Gruppe."""
        cond, args = ["1=1"], []
        for wd in norm(q).split():
            cond.append("c.nkey LIKE ?")
            args.append(f"%{wd}%")
        if group in _GROUP_ORDER:
            cond.append("c.grp=?")
            args.append(group)
        con = db.connect()
        rows = con.execute(
            "SELECT c.nkey, MAX(c.mbid) AS mbid, COUNT(DISTINCT c.mbid) AS ids, MAX(c.name) AS name, COUNT(DISTINCT c.path) AS n, "
            "GROUP_CONCAT(DISTINCT c.grp) AS grps "
            f"FROM credits c WHERE {' AND '.join(cond)} GROUP BY c.nkey ORDER BY n DESC, c.nkey LIMIT ?", (*args, max(1, min(limit, 500)))).fetchall()
        labels = dict(GROUPS)
        done = con.execute("SELECT COUNT(*) FROM track_mb").fetchone()[0]
        return {"people": [{"name": r["name"], "mbid": r["mbid"] if r["ids"] == 1 else None, "tracks": r["n"],
                            "groups": [labels[g] for g in sorted(r["grps"].split(","), key=lambda g: _GROUP_ORDER[g])]} for r in rows],
                "groups": [{"id": g, "label": label} for g, label in GROUPS],
                "looked_up": done, "total": con.execute("SELECT COUNT(*) FROM tracks").fetchone()[0], "running": state["running"]}
