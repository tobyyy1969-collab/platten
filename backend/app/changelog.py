"""Änderungsprotokoll: alles, was in der App geändert wird, zusätzlich als lesbare Dateien.

Ablage in data/meine-aenderungen/ (wird nächtlich gesichert und in die Cloud gespiegelt):

  alben/<Ordner>.json        Änderungen je Albumordner (Tags je Datei, Cover, Art, Kategorie, MusicBrainz)
  app/kategorien.json        Kategorien angelegt, umbenannt, gelöscht
  app/spotify-alben.json     Art und Kategorie von Spotify-Alben
  cover/                     hochgeladene bzw. übernommene Cover (und das Cover davor, für „Rückgängig“)
  ausgangsstand/<Datum>.json Ist-Stand aller Tags beim ersten Start mit dem Protokoll
  einstellungen.json         Einstellungen der App (Sortierung, Filter, Lautstärke …)

Dateien werden über ihren Pfad im Musikordner benannt, z. B. „flac/So80s/So80s Vol 1/01.flac“
(„flac“ bzw. „mp3“ = der eingebundene Musikordner). Das bleibt gleich, auch wenn die SSD neu
eingespielt wird oder der Server umzieht.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import os
import re
import threading
import uuid
from pathlib import Path

from . import config, db, scanner

log = logging.getLogger("bulldogbeats.changelog")

FIELDS = ("title", "artist", "albumartist", "album", "year", "genre", "track", "disc", "compilation")
FIELD_NAMES = {"title": "Titel", "artist": "Interpret", "albumartist": "Albuminterpret", "album": "Album",
               "year": "Jahr", "genre": "Genre", "track": "Titelnummer", "disc": "CD-Nummer",
               "compilation": "Sampler (Compilation)", "cover": "Cover", "art": "Art",
               "kategorie": "Kategorie", "musicbrainz": "MusicBrainz-Daten"}

_lock = threading.RLock()

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo(os.environ.get("TZ") or "Europe/Berlin")
except Exception:  # pragma: no cover - ohne tzdata
    TZ = None


def base() -> Path:
    return config.DATA_DIR / "meine-aenderungen"


def now_iso() -> str:
    return dt.datetime.now(TZ).isoformat(timespec="seconds")


# ---------------------------------------------------------------- Pfade

def rel(path: str) -> str:
    """Absoluter Pfad im Container → „flac/…“ bzw. „mp3/…“."""
    p = Path(path)
    for r in config.MUSIC_DIRS:
        try:
            return f"{Path(r).name}/{p.relative_to(r).as_posix()}".rstrip("/")
        except ValueError:
            continue
    return p.as_posix()


def absolute(relpath: str) -> str:
    head, _, rest = relpath.partition("/")
    named = [Path(r) for r in config.MUSIC_DIRS if Path(r).name == head]
    # Die Musikordner lassen sich in der App umstellen: Heißt der Ordner jetzt anders, dort suchen, wo es die Datei gibt
    for r in named + [Path(r) for r in config.MUSIC_DIRS if Path(r).name != head]:
        if rest and (r / rest).exists():
            return str(r / rest)
    return str(named[0] / rest if rest else named[0]) if named else relpath


def _safe(name: str) -> str:
    s = re.sub(r'[\x00-\x1f\\:*?"<>|]+', "_", name).replace("/", " ~ ").strip(" .")
    return s[:140] or "ohne-name"


def _album_file(folder_rel: str) -> Path:
    h = hashlib.sha1(folder_rel.encode()).hexdigest()[:6]
    return base() / "alben" / f"{_safe(folder_rel)} {h}.json"


# ---------------------------------------------------------------- Werte vergleichbar machen

def norm(field: str, v) -> str:
    if v is None:
        return ""
    if field == "compilation":
        return "1" if str(v).strip().lower() in ("1", "true", "yes", "ja") else ""
    s = str(v).strip()
    if field in ("track", "disc"):
        m = re.match(r"\d+", s)
        return str(int(m.group(0))) if m else s
    if field == "year":
        m = re.search(r"\d{4}", s)
        return m.group(0) if m else s
    return s


def file_tags(path: str, fmt: str) -> dict:
    """Tags, wie sie in der Datei stehen (ohne Ergänzungen aus Datei-/Ordnernamen)."""
    t = scanner.read_file(path, fmt)
    return {f: norm(f, t.get(f)) for f in FIELDS}


# ---------------------------------------------------------------- Schreiben

def _read_json(p: Path, default):
    try:
        return json.loads(p.read_text("utf-8"))
    except (OSError, ValueError):
        return default


def _write_json(p: Path, data) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), "utf-8")
    os.replace(tmp, p)


def _new_entry(**kw) -> dict:
    e = {"id": uuid.uuid4().hex[:12], "datum": now_iso()}
    e.update({k: v for k, v in kw.items() if v is not None or k in ("alt", "neu")})
    e["rueckgaengig"] = None
    return e


def _append(p: Path, head: dict, entries: list[dict]) -> None:
    if not entries:
        return
    with _lock:
        data = _read_json(p, None) or dict(head, aenderungen=[])
        data.update({k: v for k, v in head.items() if v})
        data.setdefault("aenderungen", []).extend(entries)
        _write_json(p, data)


def _album_head(folder_rel: str, album: str | None = None, artist: str | None = None) -> dict:
    return {"ordner": folder_rel, "album": album, "interpret": artist}


def folder_of_album(aid: str) -> str | None:
    r = db.connect().execute("SELECT dir FROM tracks WHERE album_id=? ORDER BY path LIMIT 1", (aid,)).fetchone()
    return rel(scanner.album_dir(r[0])) if r else None


def album_for_folder(folder_rel: str) -> str | None:
    d = absolute(folder_rel).rstrip("/")
    r = db.connect().execute("SELECT album_id FROM tracks WHERE dir=? OR substr(dir, 1, ?)=? ORDER BY path LIMIT 1",
                             (d, len(d) + 1, d + "/")).fetchone()
    return r[0] if r else None


def _album_target(aid: str) -> tuple[Path, dict]:
    con = db.connect()
    a = con.execute("SELECT title, artist FROM albums WHERE id=?", (aid,)).fetchone()
    folder = folder_of_album(aid)
    if folder:
        return _album_file(folder), _album_head(folder, a and a[0], a and a[1])
    name = "spotify-alben.json" if aid.startswith("sp:") else "sonstige-alben.json"
    return base() / "app" / name, {"hinweis": "Änderungen an Alben ohne eigene Dateien (nur App-Datenbank)"}


def log_tags(rows: list[dict], before: dict[int, dict], changes: dict[int, dict], quelle: str = "Tag-Editor") -> int:
    """rows: Titel (id, path, format, album_id), before: Tags vorher je Titel, changes: gewünschte Werte je Titel."""
    by_file: dict[Path, tuple[dict, list]] = {}
    con = db.connect()
    n = 0
    for r in rows:
        old = before.get(r["id"])
        if old is None:
            continue
        folder = rel(scanner.album_dir(os.path.dirname(r["path"])))
        target = _album_file(folder)
        if target not in by_file:
            a = con.execute("SELECT title, artist FROM albums WHERE id=?", (r["album_id"],)).fetchone()
            by_file[target] = (_album_head(folder, a and a[0], a and a[1]), [])
        for field, val in (changes.get(r["id"]) or {}).items():
            if field not in FIELDS:
                continue
            new = norm(field, val)
            if new != old.get(field, ""):
                by_file[target][1].append(_new_entry(art="tag", datei=rel(r["path"]), feld=field,
                                                     alt=old.get(field, ""), neu=new, quelle=quelle))
                n += 1
    for p, (head, entries) in by_file.items():
        _append(p, head, entries)
    return n


def save_cover_image(folder_rel: str, data: bytes, suffix: str = "") -> str:
    h = hashlib.sha1(data).hexdigest()[:10]
    name = f"cover/{_safe(folder_rel)[:90]} {h}{suffix}.jpg"
    p = base() / name
    if not p.exists():
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    return name


def log_cover(folder_rel: str, album: str | None, artist: str | None, jpeg: bytes, before: bytes | None,
              embedded: bool, quelle: str, files: list[str]) -> None:
    img = save_cover_image(folder_rel, jpeg)
    prev = save_cover_image(folder_rel, before, " vorher") if before else None
    e = _new_entry(art="cover", datei=folder_rel, feld="cover", alt=prev, neu=img, eingebettet=embedded,
                   sha1=hashlib.sha1(jpeg).hexdigest(), quelle=quelle,
                   dateien=sorted(rel(f) for f in files))
    _append(_album_file(folder_rel), _album_head(folder_rel, album, artist), [e])


def log_album(aid: str, feld: str, alt, neu, **extra) -> None:
    """Änderungen nur in der App-Datenbank (Art, Kategorie, MusicBrainz) zum Album protokollieren."""
    if alt == neu:
        return
    p, head = _album_target(aid)
    _append(p, head, [_new_entry(art=feld, album_id=aid, feld=feld, alt=alt, neu=neu, **extra)])


def log_category_list(aktion: str, name: str, cid: int, parent: str | None = None, alt: str | None = None) -> None:
    e = _new_entry(art="kategorie-liste", feld="kategorie", aktion=aktion, kategorie_id=cid, oberart=parent,
                   alt=alt, neu=name if aktion != "gelöscht" else None)
    _append(base() / "app" / "kategorien.json", {"hinweis": "Eigene Unterkategorien"}, [e])


# ---------------------------------------------------------------- Lesen

def _files():
    for sub in ("alben", "app"):
        d = base() / sub
        if d.is_dir():
            yield from sorted(d.glob("*.json"))


def entries() -> list[dict]:
    out = []
    for p in _files():
        data = _read_json(p, {})
        for e in data.get("aenderungen") or []:
            out.append(dict(e, _datei=str(p.relative_to(base())), _album=data.get("album"),
                            _interpret=data.get("interpret"), _ordner=data.get("ordner")))
    out.sort(key=lambda e: e.get("datum") or "")
    return out


def find(eid: str) -> tuple[Path, dict] | None:
    for p in _files():
        for e in (_read_json(p, {}).get("aenderungen") or []):
            if e.get("id") == eid:
                return p, e
    return None


def mark_undone(eid: str) -> None:
    with _lock:
        hit = find(eid)
        if not hit:
            return
        p, _ = hit
        data = _read_json(p, {})
        for e in data.get("aenderungen") or []:
            if e.get("id") == eid:
                e["rueckgaengig"] = now_iso()
        _write_json(p, data)


def counts() -> dict:
    es = [e for e in entries() if e.get("art") != "erneut-angewendet"]
    active = [e for e in es if not e.get("rueckgaengig")]
    return {"gesamt": len(es), "aktiv": len(active),
            "tags": sum(1 for e in active if e.get("art") == "tag"),
            "cover": sum(1 for e in active if e.get("art") == "cover"),
            "app": sum(1 for e in active if e.get("art") not in ("tag", "cover")),
            "alben": len({e["_datei"] for e in es}),
            "ausgangsstand": latest_baseline_name()}


# ---------------------------------------------------------------- Ausgangsstand

def latest_baseline() -> Path | None:
    d = base() / "ausgangsstand"
    files = sorted(d.glob("*.json")) if d.is_dir() else []
    return files[-1] if files else None


def latest_baseline_name() -> str | None:
    p = latest_baseline()
    return p.stem if p else None


baseline_state = {"running": False, "done": 0, "total": 0, "error": None}


def ensure_baseline() -> None:
    """Einmalig: Ist-Stand aller Tags (und der App-Zuordnungen) als Ausgangspunkt sichern."""
    if latest_baseline() or baseline_state["running"]:
        return
    con = db.connect()
    rows = con.execute("SELECT path, format FROM tracks ORDER BY path").fetchall()
    if not rows:
        return  # noch nichts eingelesen
    baseline_state.update(running=True, done=0, total=len(rows), error=None)
    try:
        files, errors = {}, {}
        for i, r in enumerate(rows):
            try:
                files[rel(r[0])] = {k: v for k, v in file_tags(r[0], r[1]).items() if v}
            except Exception as e:  # noqa: BLE001
                errors[rel(r[0])] = str(e)
            baseline_state["done"] = i + 1
        app = {
            "arten": {k: v for k, v in con.execute("SELECT id, kind FROM album_kinds")},
            "kategorien": [dict(r) for r in con.execute("SELECT id, name, parent FROM categories")],
            "album_kategorien": {k: v for k, v in con.execute("SELECT album_id, cat_id FROM album_cats")},
            "musicbrainz": {k: json.loads(v) for k, v in con.execute("SELECT album_id, data FROM album_mb")},
            "album_ordner": {r[0]: rel(scanner.album_dir(r[1])) for r in con.execute(
                "SELECT album_id, MIN(dir) FROM tracks GROUP BY album_id")},
        }
        name = dt.datetime.now(TZ).strftime("%Y-%m-%d")
        _write_json(base() / "ausgangsstand" / f"{name}.json", {
            "erstellt": now_iso(),
            "hinweis": "Ist-Stand aller Tags beim Einschalten des Änderungsprotokolls. Änderungen, die vorher "
                       "schon in die Dateien geschrieben wurden, stecken hier drin. Werte: so wie sie in den Dateien stehen.",
            "dateien": files, "nicht_lesbar": errors, "app": app})
        log.info("Ausgangsstand gespeichert: %d Dateien", len(files))
    except Exception as e:  # noqa: BLE001
        log.exception("Ausgangsstand")
        baseline_state["error"] = str(e)
    finally:
        baseline_state["running"] = False


# ---------------------------------------------------------------- Einstellungen

def write_settings(values: dict) -> None:
    with _lock:
        _write_json(base() / "einstellungen.json", {"gespeichert": now_iso(), "einstellungen": values})


def read_settings() -> dict:
    return (_read_json(base() / "einstellungen.json", {}) or {}).get("einstellungen") or {}


# ---------------------------------------------------------------- Erneut anwenden

reapply_state: dict = {"running": False, "done": 0, "total": 0, "items": None, "error": None, "at": None,
                       "baseline": False, "applied": None}


def _cover_sha(folder_abs: str) -> str | None:
    p = os.path.join(folder_abs, "cover.jpg")
    try:
        with open(p, "rb") as f:
            return hashlib.sha1(f.read()).hexdigest()
    except OSError:
        return None


def plan(with_baseline: bool) -> list[dict]:
    """Was in den Dateien anders ist als im Protokoll. Jüngste Änderung je Datei und Feld zählt."""
    targets: dict[tuple[str, str], dict] = {}
    covers: dict[str, dict] = {}
    for e in entries():
        if e.get("rueckgaengig"):
            continue
        if e.get("art") == "tag":
            targets[(e["datei"], e["feld"])] = {"soll": e.get("neu") or "", "quelle": "Protokoll", "datum": e["datum"], "id": e["id"]}
        elif e.get("art") == "cover":
            covers[e["datei"]] = e
    if with_baseline and (bl := latest_baseline()):
        for f, tags in (_read_json(bl, {}).get("dateien") or {}).items():
            for field in FIELDS:
                targets.setdefault((f, field), {"soll": tags.get(field, ""), "quelle": f"Ausgangsstand {bl.stem}",
                                                "datum": None, "id": None})
    by_file: dict[str, list] = {}
    for (f, field), t in targets.items():
        by_file.setdefault(f, []).append((field, t))
    reapply_state.update(total=len(by_file) + len(covers), done=0)
    items = []
    for f, wanted in sorted(by_file.items()):
        path = absolute(f)
        fmt = config.AUDIO_EXT.get(os.path.splitext(path)[1].lower())
        if not os.path.exists(path) or not fmt:
            if any(t["quelle"] == "Protokoll" for _, t in wanted):
                items.append({"datei": f, "feld": "-", "jetzt": None, "soll": None, "fehlt": True, "quelle": "Protokoll"})
            reapply_state["done"] += 1
            continue
        try:
            cur = file_tags(path, fmt)
        except Exception as e:  # noqa: BLE001
            items.append({"datei": f, "feld": "-", "jetzt": None, "soll": None, "fehler": str(e), "quelle": "Protokoll"})
            reapply_state["done"] += 1
            continue
        for field, t in sorted(wanted):
            if cur.get(field, "") != t["soll"]:
                items.append({"datei": f, "feld": field, "jetzt": cur.get(field, ""), "soll": t["soll"],
                              "quelle": t["quelle"], "datum": t["datum"], "id": t["id"]})
        reapply_state["done"] += 1
    for folder, e in sorted(covers.items()):
        fa = absolute(folder)
        if not os.path.isdir(fa):
            items.append({"datei": folder, "feld": "cover", "fehlt": True, "quelle": "Protokoll"})
        elif _cover_sha(os.path.dirname(absolute(e["dateien"][0])) if e.get("dateien") else fa) != e.get("sha1") \
                and (base() / e["neu"]).exists():
            items.append({"datei": folder, "feld": "cover", "jetzt": "anderes oder kein Cover", "soll": e["neu"],
                          "quelle": "Protokoll", "datum": e["datum"], "id": e["id"], "eingebettet": e.get("eingebettet"),
                          "dateien": e.get("dateien")})
        reapply_state["done"] += 1
    for i, it in enumerate(items):
        it["nr"] = i
    return items


def run_plan(with_baseline: bool) -> None:
    reapply_state.update(running=True, items=None, error=None, baseline=with_baseline, applied=None)
    try:
        reapply_state["items"] = plan(with_baseline)
        reapply_state["at"] = now_iso()
    except Exception as e:  # noqa: BLE001
        log.exception("Vorschau erneut anwenden")
        reapply_state["error"] = str(e)
    finally:
        reapply_state["running"] = False


def embed_cover(folder_abs: str, jpeg: bytes | None, embedded: bool, files: list[str] | None = None) -> list[str]:
    """Cover neben die Dateien des Albums legen (cover.jpg) und auf Wunsch in die Dateien einbetten.
    files: Dateien des Albums („flac/…“), sonst alle Musikdateien im Ordner.
    jpeg=None: cover.jpg entfernen und eingebettete Bilder löschen (Rückgängig ohne Cover davor)."""
    from . import tagwrite
    errors, paths = [], []
    if files:
        for f in files:
            p = absolute(f)
            fmt = config.AUDIO_EXT.get(os.path.splitext(p)[1].lower())
            if fmt and os.path.exists(p):
                paths.append((p, fmt))
    else:
        for dirpath, _dirs, names in os.walk(folder_abs):
            for fn in names:
                fmt = config.AUDIO_EXT.get(os.path.splitext(fn)[1].lower())
                if fmt and not fn.startswith("._"):
                    paths.append((os.path.join(dirpath, fn), fmt))
    dirs = sorted({os.path.dirname(p) for p, _ in paths}) or [folder_abs]
    for d in dirs:
        target = os.path.join(d, "cover.jpg")
        if jpeg:
            tmp = target + ".bb-tmp"  # erst vollständig schreiben, dann tauschen
            with open(tmp, "wb") as f:
                f.write(jpeg)
            os.replace(tmp, target)
        elif os.path.exists(target):
            os.remove(target)
    if embedded:
        w = h = 0
        if jpeg:
            from PIL import Image
            import io
            with Image.open(io.BytesIO(jpeg)) as im:
                w, h = im.size
        for p, fmt in paths:
            try:
                if jpeg:
                    tagwrite.set_picture(p, fmt, jpeg, w, h)
                else:
                    tagwrite.clear_pictures(p, fmt)
            except Exception as e:  # noqa: BLE001
                errors.append(f"{os.path.basename(p)}: {e}")
    if paths:
        scanner.reread([p for p, _ in paths])
    return errors


def apply_items(nrs: list[int] | None) -> dict:
    """Ausgewählte Punkte der Vorschau in die Dateien schreiben."""
    from . import tagwrite
    items = reapply_state.get("items") or []
    chosen = [it for it in items if (nrs is None or it["nr"] in nrs) and not it.get("fehlt") and not it.get("fehler")]
    by_file: dict[str, dict] = {}
    for it in chosen:
        if it["feld"] != "cover":
            by_file.setdefault(it["datei"], {})[it["feld"]] = it["soll"]
    done, errors = [], []
    for f, changes in by_file.items():
        path = absolute(f)
        fmt = config.AUDIO_EXT.get(os.path.splitext(path)[1].lower())
        try:
            tagwrite.write(path, fmt, changes)
            done.append(path)
        except Exception as e:  # noqa: BLE001
            errors.append(f"{f}: {e}")
    if done:
        scanner.reread(done)
    covers = 0
    for it in chosen:
        if it["feld"] == "cover":
            try:
                errors += embed_cover(absolute(it["datei"]), (base() / it["soll"]).read_bytes(), bool(it.get("eingebettet")),
                                      it.get("dateien"))
                covers += 1
            except Exception as e:  # noqa: BLE001
                errors.append(f"{it['datei']} (Cover): {e}")
    res = {"dateien": len(done), "cover": covers, "fehler": errors, "at": now_iso()}
    reapply_state.update(items=None, applied=res)
    _append(base() / "app" / "erneut-angewendet.json", {"hinweis": "Wann das Protokoll wieder in die Dateien geschrieben wurde"},
            [_new_entry(art="erneut-angewendet", feld="-", alt=None, neu=f"{len(done)} Dateien, {covers} Cover",
                        punkte=len(chosen), fehler=errors[:20])])
    return res
