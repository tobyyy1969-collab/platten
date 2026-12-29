"""Findet Alben, die mehrfach auf der Platte liegen (für die Aufräumliste). Zeigt nur an, löscht nichts.

Eine "Fassung" ist ein Album in einem Ordner und einem Format. Verglichen werden die Lieder (Titel und
Länge), nicht nur die Namen: So fallen auch Kopien mit anders geschriebenem Namen auf, und Fassungen, die
die App in einem Album zusammenlegt (gleiche Tags in zwei Ordnern, FLAC und MP3).

Stufen einer Gruppe:
  same    dieselben Lieder zweimal im selben Format
  format  dieselben Lieder als FLAC und als MP3
  maybe   gleicher Name, ein Teil der Lieder gleich (andere Ausgabe, unvollständige Kopie)
  split   gleicher Name, aber andere Lieder (auf zwei Ordner verteilt oder wirklich verschieden)
"""
from __future__ import annotations

import hashlib
import os
import re
from collections import Counter, defaultdict

from . import config, db, scanner

LEVELS = ("same", "format", "maybe", "split")
_COPY_SUFFIX = re.compile(r"\s*[\(\[]\s*\d+\s*[\)\]]$|\s+(?:copy|kopie)(?:\s*\d+)?$", re.I)
_REMASTER = re.compile(r"\s+[-–]\s+(?:(?:19|20)\d\d\s+)?(?:digital(?:ly)?\s+)?remaster(?:ed)?(?:\s+(?:19|20)\d\d)?(?:\s+version)?\s*$", re.I)
_FEAT = re.compile(r"\s*[\(\[]?\s*\b(?:feat|ft|featuring)\b\.?.*$", re.I)
_MIN = 3          # weniger Lieder sagen für sich allein nichts aus
_COMMON = 80      # Lied steht auf mehr Fassungen: taugt nicht mehr zum Suchen


def _loose(s: str | None) -> str:
    return " ".join(sorted(scanner.norm(s).split()))


def _title(s: str | None) -> str:
    return scanner.norm(_FEAT.sub("", _REMASTER.sub("", _COPY_SUFFIX.sub("", s or ""))))


def _near(a: float | None, b: float | None, tol: float) -> bool:
    return not a or not b or abs(a - b) <= tol


def _shared(a: dict, b: dict) -> int:
    """Wie viele Lieder von a und b dieselben sind (gleicher Titel und Länge, oder gleicher Platz und Länge)."""
    by_title, by_pos = defaultdict(list), {}
    for i, t in enumerate(b["songs"]):
        by_title[t["key"]].append(i)
        if t["track"]:
            by_pos[(t["disc"], t["track"])] = i
    used, rest = set(), []
    for t in a["songs"]:
        hit = next((i for i in by_title.get(t["key"], ()) if i not in used
                    and _near(t["duration"], b["songs"][i]["duration"], 6)), None)
        if hit is None:
            rest.append(t)
        else:
            used.add(hit)
    for t in rest:  # anders geschriebene Titel: gleiche Nummer und fast genau gleiche Länge
        i = by_pos.get((t["disc"], t["track"])) if t["track"] and t["duration"] else None
        if i is not None and i not in used and b["songs"][i]["duration"] and _near(t["duration"], b["songs"][i]["duration"], 1.5):
            used.add(i)
    return len(used)


def _level(a: dict, b: dict) -> str | None:
    named = a["name"] == b["name"]
    small, big = sorted((len(a["songs"]), len(b["songs"])))
    if not named and small < _MIN:
        return None
    n = _shared(a, b)
    if n >= 0.8 * big and (n >= _MIN or n == big):
        return "same" if a["format"] == b["format"] else "format"
    if not named:
        return None
    if n >= _MIN and n >= 0.5 * small:
        return "maybe"
    # Im selben App-Album ist "andere Lieder in anderem Ordner" normal (CD 1, CD 2)
    return "split" if a["album_id"] != b["album_id"] else None


def _shown_path(d: str) -> str:
    """Ordner ab dem Musikordner; bei mehreren Musikordnern mit dessen Namen davor."""
    for r in config.MUSIC_DIRS:
        root = str(r).rstrip("/")
        if d == root or d.startswith(root + "/"):
            rest = d[len(root):].strip("/")
            return "/".join(x for x in (r.name if len(config.MUSIC_DIRS) > 1 else "", rest) if x) or r.name
    return d


def _copies(con) -> list[dict]:
    albums = {r["id"]: r for r in con.execute("SELECT * FROM albums") if (r["kind"] or "") != "single"}
    parts: dict[tuple, list] = defaultdict(list)
    for t in con.execute("SELECT album_id, path, dir, format, disc, track, title, artist, duration, size, bitrate, samplerate, bitdepth "
                         "FROM tracks WHERE album_id IS NOT NULL ORDER BY path"):
        if t["album_id"] in albums:
            parts[(t["album_id"], scanner.album_dir(t["dir"]), t["format"])].append(t)
    out = []
    for (aid, ad, fmt), ts in parts.items():
        a = albums[aid]
        songs, seen = [], set()
        for t in ts:
            s = {"key": _title(t["title"]), "artist": _loose(_FEAT.sub("", t["artist"] or "")), "disc": t["disc"] or 1,
                 "track": t["track"], "duration": t["duration"]}
            # "01.flac" und "01 (1).flac" im selben Ordner zählen einmal (steht unter "Doppelte Titel")
            k = (s["key"], s["artist"], s["disc"], round(t["duration"] or 0))
            if k not in seen:
                seen.add(k)
                songs.append(s)
        dirs = sorted({t["dir"] for t in ts})
        out.append({"album_id": aid, "dir": ad, "format": fmt, "songs": songs, "rows": ts,
                    "album": a,
                    # Sampler heißen beim Interpreten mal "Various", mal "Verschiedene", mal wie die Reihe
                    "name": ("" if a["compilation"] or scanner.is_various(a["artist"]) else _loose(a["artist"]), _loose(a["title"])),
                    "paths": [_shown_path(d) for d in (dirs if len(dirs) <= 4 else [os.path.commonpath(dirs)])],
                    # vergleichbare Güte: FLAC vor MP3, dann Bittiefe/Abtastrate bzw. Bitrate
                    "grade": (1, Counter(t["bitdepth"] or 16 for t in ts).most_common(1)[0][0],
                              Counter(t["samplerate"] or 44100 for t in ts).most_common(1)[0][0]) if fmt == "FLAC"
                    else (0, 0, round(sum(t["bitrate"] or 0 for t in ts) / len(ts) / 16)),
                    "sizes": sorted(t["size"] or 0 for t in ts)})
    return out


def _pairs(copies: list[dict]) -> set[tuple[int, int]]:
    """Welche Fassungen sich zu vergleichen lohnt: gleicher Name oder viele gemeinsame Lieder."""
    pairs = set()
    by_name, by_song = defaultdict(list), defaultdict(set)
    for i, c in enumerate(copies):
        by_name[c["name"]].append(i)
        for s in c["songs"]:
            if s["key"]:
                by_song[s["key"]].add(i)  # ohne Interpret: der ist bei Samplern oft verschieden eingetragen
    for ix in by_name.values():
        pairs.update((a, b) for n, a in enumerate(ix) for b in ix[n + 1:])
    common: Counter = Counter()
    for ix in by_song.values():
        if 1 < len(ix) <= _COMMON:
            ix = sorted(ix)
            common.update((a, b) for n, a in enumerate(ix) for b in ix[n + 1:])
    for (a, b), n in common.items():
        if n >= _MIN and n >= 0.5 * max(len(copies[a]["songs"]), len(copies[b]["songs"])):
            pairs.add((a, b))
    return pairs


def _best(group: list[dict]) -> dict | None:
    """Fassung, die bei Liedern und Güte überall mindestens gleichauf und irgendwo besser ist als jede andere."""
    for c in group:
        others = [o for o in group if o is not c]
        if all(len(c["songs"]) >= len(o["songs"]) and c["grade"] >= o["grade"]
               and (len(c["songs"]), c["grade"]) != (len(o["songs"]), o["grade"]) for o in others):
            return c
    return None


def find(brief) -> tuple[list[dict], dict[tuple, int]]:
    """Gruppen doppelter Alben, dazu (Album, Ordner, Format) → Nummer der Gruppe. `brief(album)` liefert die Kurzform."""
    con = db.connect()
    copies = _copies(con)
    parent = list(range(len(copies)))

    def top(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    strongest: dict[int, int] = {}
    for a, b in _pairs(copies):
        lv = _level(copies[a], copies[b])
        if lv is None:
            continue
        parent[top(a)] = top(b)
        for i in (a, b):
            strongest[i] = min(strongest.get(i, 9), LEVELS.index(lv))
    members = defaultdict(list)
    for i in strongest:
        members[top(i)].append(i)

    ignored = {r[0] for r in con.execute("SELECT key FROM dup_ignored")}
    groups, where = [], {}
    for ix in members.values():
        ix.sort(key=lambda i: (-copies[i]["grade"][0], -len(copies[i]["songs"]), copies[i]["paths"]))
        lv = min(strongest[i] for i in ix)
        g = [copies[i] for i in ix]
        key = hashlib.sha1("\n".join(sorted(f'{c["paths"]}|{c["format"]}' for c in g)).encode()).hexdigest()[:16]
        core = [c for i, c in zip(ix, g) if strongest[i] == lv]
        best = _best(core) if LEVELS[lv] in ("same", "format") else None
        for c in g:
            where[(c["album_id"], c["dir"], c["format"])] = len(groups)
        groups.append({
            "key": key, "level": LEVELS[lv], "ignored": key in ignored,
            # gleiche Dateigrößen: so gut wie sicher eine reine Kopie
            "identical": LEVELS[lv] == "same" and len(core) == len(g) and all(c["sizes"] == g[0]["sizes"] for c in g),
            "copies": [{**brief(c["album"]), "formats": [c["format"]], "tracks": len(c["rows"]), "quality": scanner._quality(c["rows"]),
                        "paths": c["paths"], "size": sum(c["sizes"]), "best": c is best,
                        "other": strongest[i] > lv} for i, c in zip(ix, g)]})
    return groups, where


def ignore(key: str, on: bool) -> None:
    with db.writing() as w:
        if on:
            w.execute("INSERT OR REPLACE INTO dup_ignored VALUES(?, strftime('%s','now'))", (key,))
        else:
            w.execute("DELETE FROM dup_ignored WHERE key=?", (key,))
