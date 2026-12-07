"""BulldogBeats Server: Bibliothek, Cover, Streaming und die Oberfläche."""
from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import threading
import urllib.request
import time

import anyio

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import access, backup, changelog, config, db, loudness, lyrics, musicbrainz, scanner, tagwrite

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("bulldogbeats")

app = FastAPI(title="BulldogBeats", docs_url="/api/docs", openapi_url="/api/openapi.json")


class _GZipExceptMedia:
    """GZip nur für Text (Listen, App). Musik und Bilder nie komprimieren: Komprimierte
    Teilantworten (Range) passen nicht mehr zu Content-Range und brechen die Wiedergabe ab."""

    def __init__(self, app):
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=1000)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["path"].startswith(("/api/stream/", "/api/cover/")):
            await self.app(scope, receive, send)
        else:
            await self.gzip(scope, receive, send)


app.add_middleware(_GZipExceptMedia)
app.add_middleware(access.FunnelGate)
access.routes(app)

MIME = {"FLAC": "audio/flac", "MP3": "audio/mpeg"}
COVER_SIZES = (120, 300, 600, 1200)


# ---------------------------------------------------------------- Start

def _scan_loop() -> None:
    scanner.scan()
    while config.RESCAN_HOURS > 0:
        time.sleep(config.RESCAN_HOURS * 3600)
        scanner.scan()


@app.on_event("startup")
def startup() -> None:
    db.init()
    (config.DATA_DIR / "covers").mkdir(parents=True, exist_ok=True)
    (config.DATA_DIR / "rclone").mkdir(parents=True, exist_ok=True)
    changelog.base().mkdir(parents=True, exist_ok=True)
    if os.environ.get("BB_NO_AUTOSCAN") != "1":
        threading.Thread(target=_scan_loop, daemon=True, name="scan").start()
    if os.environ.get("BB_NO_PREFETCH") != "1":
        threading.Thread(target=musicbrainz.prefetch_loop, daemon=True, name="mb-prefetch").start()
    if os.environ.get("BB_NO_LOUDNESS") != "1":
        threading.Thread(target=loudness.loop, daemon=True, name="loudness").start()
    _import_settings()
    if os.environ.get("BB_NO_BACKUP") != "1":
        threading.Thread(target=backup.loop, daemon=True, name="backup").start()


def _version() -> str:
    r = db.connect().execute("SELECT value FROM meta WHERE key='library_version'").fetchone()
    return r[0] if r else "0"


# ---------------------------------------------------------------- Bibliothek

def _mb_over(aid: str | None = None) -> dict:
    """Von MusicBrainz übernommene Daten (alle oder für ein Album)."""
    con = db.connect()
    rows = con.execute("SELECT album_id, data FROM album_mb" + (" WHERE album_id=?" if aid else ""),
                       (aid,) if aid else ()).fetchall()
    return {r[0]: json.loads(r[1]) for r in rows}


def _bump_version() -> None:
    with db.writing() as w:
        w.execute("INSERT OR REPLACE INTO meta VALUES('library_version', ?)", (str(time.time()),))


def _album_out(r, ov: dict | None = None) -> dict:
    ov = ov or {}
    return {"id": r["id"], "title": r["title"], "artist": r["artist"], "year": ov.get("year") or r["year"],
            "formats": (r["formats"] or "").split(",") if r["formats"] else [],
            "quality": r["quality"], "tracks": r["track_count"], "added": r["added"],
            "compilation": bool(r["compilation"]), "kind": r["kind"] or "solo",
            "cover": bool(r["cover_path"] or r["cover_track"] or ov.get("cover")), "mb": bool(ov)}


@app.get("/api/status")
def status():
    con = db.connect()
    counts = {f: n for f, n in con.execute("SELECT format, COUNT(*) FROM tracks GROUP BY format")}
    albums_by_format = {
        "FLAC": con.execute("SELECT COUNT(*) FROM albums WHERE formats LIKE '%FLAC%'").fetchone()[0],
        "MP3": con.execute("SELECT COUNT(*) FROM albums WHERE formats LIKE '%MP3%'").fetchone()[0],
    }
    return {"scan": scanner.state, "tracks": counts, "albums": albums_by_format,
            "version": _version(), "music_dirs": [str(d) for d in config.MUSIC_DIRS],
            "spotify_client_id": config.SPOTIFY_CLIENT_ID, "tidal_client_id": config.TIDAL_CLIENT_ID,
            "mb_prefetch": musicbrainz.prefetch_state, "loudness": loudness.state}


@app.post("/api/scan")
def start_scan(full: bool = False):
    if scanner.state["running"]:
        return {"started": False, "reason": "läuft bereits"}
    threading.Thread(target=scanner.scan, kwargs={"full": full}, daemon=True).start()
    return {"started": True}


@app.get("/api/albums")
def albums(request: Request):
    v = _version()
    if request.headers.get("if-none-match") == f'"{v}"':
        return Response(status_code=304)
    rows = db.connect().execute("SELECT * FROM albums").fetchall()
    ov = _mb_over()
    return JSONResponse({"version": v, "albums": [_album_out(r, ov.get(r["id"])) for r in rows]},
                        headers={"ETag": f'"{v}"', "Cache-Control": "no-cache"})


KINDS = ("solo", "sampler", "soundtrack")


@app.get("/api/kinds")
def kinds():
    """Von Jürgen geänderte Album-Arten (überschreiben die automatische Erkennung)."""
    return {r[0]: r[1] for r in db.connect().execute("SELECT id, kind FROM album_kinds")}


_DEFAULT_CATS = [("Solo Deutsch", "solo"), ("Bravo Hits", "sampler"), ("So80s", "sampler"),
                 ("Now That's What I Call Music!", "sampler")]


def _seed_categories() -> None:
    con = db.connect()
    if con.execute("SELECT 1 FROM meta WHERE key='cats_seeded'").fetchone():
        return
    with db.writing() as w:
        if not w.execute("SELECT 1 FROM categories LIMIT 1").fetchone():
            w.executemany("INSERT INTO categories(name, parent) VALUES(?,?)", _DEFAULT_CATS)
        w.execute("INSERT OR REPLACE INTO meta VALUES('cats_seeded', '1')")


@app.get("/api/categories")
def categories():
    _seed_categories()
    con = db.connect()
    return {"cats": [dict(r) for r in con.execute("SELECT id, name, parent FROM categories ORDER BY parent, name COLLATE NOCASE")],
            "albums": {r[0]: r[1] for r in con.execute("SELECT album_id, cat_id FROM album_cats")}}


@app.post("/api/categories")
async def category_add(request: Request):
    b = await request.json()
    name, parent = str(b.get("name") or "").strip()[:80], b.get("parent")
    if not name or parent not in KINDS:
        raise HTTPException(400, "Name und Art angeben")
    with db.writing() as w:
        cur = w.execute("INSERT INTO categories(name, parent) VALUES(?,?)", (name, parent))
        cid = cur.lastrowid
    changelog.log_category_list("angelegt", name, cid, parent)
    return {"id": cid, "name": name, "parent": parent}


@app.put("/api/categories/{cid}")
async def category_rename(cid: int, request: Request):
    name = str((await request.json()).get("name") or "").strip()[:80]
    if not name:
        raise HTTPException(400, "Name fehlt")
    old = db.connect().execute("SELECT name, parent FROM categories WHERE id=?", (cid,)).fetchone()
    with db.writing() as w:
        w.execute("UPDATE categories SET name=? WHERE id=?", (name, cid))
    if old and old[0] != name:
        changelog.log_category_list("umbenannt", name, cid, old[1], alt=old[0])
    return {"ok": True}


@app.delete("/api/categories/{cid}")
def category_delete(cid: int):
    """Kategorie löschen. Die Alben bleiben, sie stehen danach wieder nur unter der Hauptart."""
    con = db.connect()
    old = con.execute("SELECT name, parent FROM categories WHERE id=?", (cid,)).fetchone()
    members = [r[0] for r in con.execute("SELECT album_id FROM album_cats WHERE cat_id=?", (cid,))]
    with db.writing() as w:
        w.execute("DELETE FROM album_cats WHERE cat_id=?", (cid,))
        w.execute("DELETE FROM categories WHERE id=?", (cid,))
    if old:
        changelog.log_category_list("gelöscht", old[0], cid, old[1], alt=old[0])
        for aid in members:
            changelog.log_album(aid, "kategorie", old[0], None, alt_id=cid, neu_id=None)
    return {"ok": True}


@app.put("/api/album/{aid}/category")
def album_category(aid: str, cat: int | None = None):
    """Album einer Unterkategorie zuordnen (setzt auch die passende Art), ohne cat: Zuordnung entfernen."""
    before = _album_meta(aid)
    try:
        return _album_category(aid, cat)
    finally:
        _log_album_meta(aid, before)


def _album_meta(aid: str) -> dict:
    con = db.connect()
    k = con.execute("SELECT kind FROM album_kinds WHERE id=?", (aid,)).fetchone()
    c = con.execute("SELECT c.id, c.name FROM album_cats a JOIN categories c ON c.id=a.cat_id WHERE a.album_id=?", (aid,)).fetchone()
    return {"kind": k[0] if k else None, "cat": (c[0], c[1]) if c else (None, None)}


def _log_album_meta(aid: str, before: dict) -> None:
    after = _album_meta(aid)
    changelog.log_album(aid, "art", before["kind"], after["kind"])
    if before["cat"] != after["cat"]:
        changelog.log_album(aid, "kategorie", before["cat"][1], after["cat"][1], alt_id=before["cat"][0], neu_id=after["cat"][0])


def _album_category(aid: str, cat: int | None):
    with db.writing() as w:
        if cat is None:
            w.execute("DELETE FROM album_cats WHERE album_id=?", (aid,))
            return {"id": aid, "cat": None}
        c = w.execute("SELECT parent FROM categories WHERE id=?", (cat,)).fetchone()
        if not c:
            raise HTTPException(404, "Kategorie gibt es nicht")
        w.execute("INSERT OR REPLACE INTO album_cats VALUES(?,?)", (aid, cat))
        w.execute("INSERT OR REPLACE INTO album_kinds VALUES(?,?)", (aid, c[0]))
    return {"id": aid, "cat": cat, "kind": c[0]}


@app.put("/api/kinds/{aid}")
def set_kind(aid: str, kind: str = ""):
    before = _album_meta(aid)
    try:
        return _set_kind(aid, kind)
    finally:
        _log_album_meta(aid, before)


def _set_kind(aid: str, kind: str):
    with db.writing() as w:
        if kind in KINDS:
            w.execute("INSERT OR REPLACE INTO album_kinds VALUES(?,?)", (aid, kind))
        else:
            w.execute("DELETE FROM album_kinds WHERE id=?", (aid,))
        # Eine Unterkategorie gehört zu genau einer Art: beim Wechsel der Art fällt sie weg
        w.execute("DELETE FROM album_cats WHERE album_id=?", (aid,))
    return {"id": aid, "kind": kind if kind in KINDS else None}


@app.get("/api/info/artist")
def info_artist(name: str):
    """Biografie, ähnliche Interpreten und Diskografie (MusicBrainz, Wikipedia, ListenBrainz)."""
    titles = [r[0] for r in db.connect().execute("SELECT title FROM albums WHERE artist=?", (name,))]
    return musicbrainz.artist(name, titles)


@app.get("/api/info/album")
def info_album(artist: str, title: str):
    """Erstveröffentlichung und Label eines Albums laut MusicBrainz."""
    return musicbrainz.album(artist, title)


def _mb_plan(aid: str) -> dict:
    """Was von MusicBrainz übernommen würde: Cover, Jahr und Liedtitel (je Format in der Reihenfolge des Albums)."""
    con = db.connect()
    a = con.execute("SELECT * FROM albums WHERE id=?", (aid,)).fetchone()
    if not a:
        raise HTTPException(404, "Album nicht gefunden")
    info = musicbrainz.album(a["artist"], a["title"])
    if not info.get("found"):
        return {"found": False, "error": info.get("error")}
    rows = con.execute("SELECT * FROM tracks WHERE album_id=? ORDER BY format, COALESCE(disc,1), COALESCE(track,999), path",
                       (aid,)).fetchall()
    by_fmt: dict[str, list] = {}
    for r in rows:
        by_fmt.setdefault(r["format"], []).append(r)
    main = by_fmt.get((a["formats"] or "FLAC").split(",")[0]) or rows
    try:
        rel = musicbrainz.release_tracks(info["id"], len(main))
    except Exception as e:
        log.warning("MusicBrainz-Titelliste %s: %s", aid, e)
        return {"found": False, "error": "MusicBrainz ist gerade nicht erreichbar. Bitte gleich noch einmal versuchen."}
    mb_tracks = (rel or {}).get("tracks") or []
    various = scanner.is_various(a["artist"])
    fixes, preview = {}, []
    for fmt, trs in by_fmt.items():
        for i, r in enumerate(trs):
            if i >= len(mb_tracks):
                break
            m = mb_tracks[i]
            fix = {"title": m["title"], "track": i + 1 if len({t["disc"] for t in trs}) <= 1 else m["pos"], "disc": m.get("disc"),
                   "artist": m["artist"] if (various or (m["artist"] and scanner.norm(m["artist"]) != scanner.norm(a["artist"]))) else a["artist"]}
            fixes[str(r["id"])] = fix
            if trs is main:
                preview.append({"id": r["id"], "old": r["title"], "new": m["title"], "artist": fix["artist"]})
    year = int(info["date"][:4]) if (info.get("date") or "")[:4].isdigit() else None
    return {"found": True, "rg": info["id"], "release": (rel or {}).get("id"), "url": info.get("url"),
            "date": info.get("date"), "year": year, "label": info.get("label"),
            "mb_title": info.get("title"), "fuzzy": bool(info.get("fuzzy")),
            "cover_url": musicbrainz.cover_url((rel or {}).get("id") if (rel or {}).get("front") else None, info["id"], 500),
            "has_cover": bool(a["cover_path"] or a["cover_track"]), "count_local": len(main), "count_mb": len(mb_tracks),
            "count_match": len(mb_tracks) == len(main), "tracks": preview, "fixes": fixes,
            "applied": bool(_mb_over(aid))}


@app.get("/api/album/{aid}/mb")
def mb_preview(aid: str, fixes: bool = False):
    """Vorschau. Mit fixes=1 auch die Werte je Datei (für den Tag-Editor, der sie in die Felder einträgt)."""
    p = _mb_plan(aid)
    if not fixes:
        p.pop("fixes", None)
    return p


@app.post("/api/album/{aid}/mb")
def mb_apply(aid: str, cover: bool = True, titles: bool = True, year: bool = True):
    """Daten von MusicBrainz übernehmen – nur in die App-Datenbank, die Musikdateien bleiben unverändert."""
    p = _mb_plan(aid)
    if not p.get("found"):
        raise HTTPException(404, p.get("error") or "Bei MusicBrainz nicht gefunden")
    data = {"rg": p["rg"], "release": p["release"], "applied": time.time()}
    if year and p["year"]:
        data["year"] = p["year"]
    if titles:
        data["tracks"] = p["fixes"]
    got_cover = False
    if cover:
        img = musicbrainz.download_cover(p["release"], p["rg"])
        if img:
            d = config.DATA_DIR / "covers" / "mb"
            d.mkdir(parents=True, exist_ok=True)
            (d / f"{aid}.jpg").write_bytes(img)
            data["cover"] = True
            got_cover = True
    if not got_cover and "year" not in data and "tracks" not in data:
        raise HTTPException(404, "Bei MusicBrainz gibt es für dieses Album leider kein Cover.")
    old = _mb_over(aid).get(aid)
    with db.writing() as w:
        w.execute("INSERT OR REPLACE INTO album_mb VALUES(?,?,?)", (aid, json.dumps(data, ensure_ascii=False), time.time()))
    _bump_version()
    changelog.log_album(aid, "musicbrainz", _mb_summary(old), _mb_summary(data), musicbrainz_id=p["rg"],
                        daten={k: v for k, v in data.items() if k != "applied"})
    return {"ok": True, "cover": got_cover, "titles": len(data.get("tracks") or {}), "year": data.get("year")}


@app.get("/api/album/{aid}/tags")
def album_tags(aid: str):
    """Die Tags so, wie sie in den Dateien stehen (ohne Übernahmen von MusicBrainz)."""
    rows = db.connect().execute(
        "SELECT * FROM tracks WHERE album_id=? ORDER BY format, COALESCE(disc,1), COALESCE(track,999), path", (aid,)).fetchall()
    if not rows:
        raise HTTPException(404, "Album nicht gefunden")
    return {"writable": _writable(rows[0]["path"]), "tracks": [
        {k: r[k] for k in ("id", "format", "title", "artist", "albumartist", "album", "year", "genre", "track", "disc", "compilation")}
        | {"file": os.path.basename(r["path"]), "folder": scanner.album_dir(r["dir"])} for r in rows]}


def _writable(path: str) -> bool:
    return os.access(path, os.W_OK) and os.access(os.path.dirname(path), os.W_OK)


@app.post("/api/tags")
async def tags_write(request: Request):
    """Tags direkt in die Musikdateien schreiben. Body: {"tracks": {"<id>": {"title": …, …}}}"""
    body = await request.json()
    wanted = {int(k): v for k, v in (body.get("tracks") or {}).items() if isinstance(v, dict)}
    if not wanted:
        raise HTTPException(400, "Keine Änderungen")
    if scanner.state["running"]:
        raise HTTPException(409, "Gerade wird die Musik eingelesen. Bitte gleich noch einmal versuchen.")
    con = db.connect()
    rows = {r["id"]: r for r in con.execute(
        f"SELECT id, path, format, album_id FROM tracks WHERE id IN ({','.join('?' * len(wanted))})", list(wanted))}
    if len(rows) != len(wanted):
        raise HTTPException(404, "Einige Titel gibt es nicht mehr. Bitte die Seite neu laden.")
    locked = [os.path.basename(r["path"]) for r in rows.values() if not _writable(r["path"])]
    if locked:
        raise HTTPException(403, "Der Musikordner ist nur lesbar. Auf dem Server muss in der .env MUSIC_MODE=rw stehen.")
    before = await anyio.to_thread.run_sync(_tags_before, list(rows.values()))
    done, errors, ok_ids = [], [], set()
    for tid, changes in wanted.items():
        r = rows[tid]
        try:
            await anyio.to_thread.run_sync(tagwrite.write, r["path"], r["format"], changes)
            done.append(r["path"])
            ok_ids.add(tid)
        except Exception as e:  # noqa: BLE001
            log.warning("Tags schreiben %s: %s", r["path"], e)
            errors.append(f"{os.path.basename(r['path'])}: {e}")
    if ok_ids:
        try:
            changelog.log_tags([dict(rows[t]) for t in ok_ids], before, wanted,
                               quelle=str(body.get("quelle") or "Tag-Editor")[:60])
        except Exception:  # noqa: BLE001 - Protokoll darf das Speichern nicht verhindern
            log.exception("Änderungsprotokoll")
    if done:
        await anyio.to_thread.run_sync(scanner.reread, done)
        # Titel/Jahr aus MusicBrainz würden die eigenen Änderungen überdecken: nur das Cover behalten
        old_albums = {r["album_id"] for r in rows.values()}
        with db.writing() as w:
            for aid in old_albums:
                m = w.execute("SELECT data FROM album_mb WHERE album_id=?", (aid,)).fetchone()
                if m:
                    d = json.loads(m[0])
                    d.pop("tracks", None)
                    d.pop("year", None)
                    w.execute("UPDATE album_mb SET data=? WHERE album_id=?", (json.dumps(d, ensure_ascii=False), aid))
        _bump_version()
    new_id = con.execute("SELECT album_id FROM tracks WHERE id=?", (next(iter(wanted)),)).fetchone()
    if done and new_id:
        _carry_album_meta({r["album_id"] for r in rows.values()}, new_id[0])
    return {"ok": not errors, "written": len(done), "errors": errors, "album_id": new_id[0] if new_id else None}


def _tags_before(rows) -> dict:
    out = {}
    for r in rows:
        try:
            out[r["id"]] = changelog.file_tags(r["path"], r["format"])
        except Exception as e:  # noqa: BLE001
            log.warning("Tags vorher lesen %s: %s", r["path"], e)
    return out


def _carry_album_meta(old_ids: set, new_id: str) -> None:
    """Neuer Albumname = neue Album-Nummer: Art und Kategorie mitnehmen."""
    with db.writing() as w:
        for old in set(old_ids) - {new_id}:
            for table, col in (("album_kinds", "id"), ("album_cats", "album_id")):
                w.execute(f"INSERT OR IGNORE INTO {table} SELECT ?, {'kind' if table == 'album_kinds' else 'cat_id'} FROM {table} WHERE {col}=?",
                          (new_id, old))


_COVER_HOSTS = ("i.scdn.co", "mosaic.scdn.co", "resources.tidal.com", "coverartarchive.org", "archive.org")


@app.post("/api/album/{aid}/cover")
async def cover_set(aid: str, request: Request, embed: bool = True):
    """Eigenes Cover: als cover.jpg in den Albumordner legen und auf Wunsch in die Dateien einbetten.
    Body: das Bild selbst (image/*) oder JSON {"url": …} bzw. {"source": "mb"}."""
    con = db.connect()
    rows = con.execute("SELECT id, path, format FROM tracks WHERE album_id=?", (aid,)).fetchall()
    if not rows:
        raise HTTPException(404, "Album nicht gefunden")
    quelle = "eigenes Bild"
    if not all(_writable(r["path"]) for r in rows):
        raise HTTPException(403, "Der Musikordner ist nur lesbar. Auf dem Server muss in der .env MUSIC_MODE=rw stehen.")
    if request.headers.get("content-type", "").startswith("application/json"):
        body = await request.json()
        if body.get("source") == "mb":
            quelle = "MusicBrainz"
            p = await anyio.to_thread.run_sync(_mb_plan, aid)
            raw = p.get("found") and await anyio.to_thread.run_sync(musicbrainz.download_cover, p["release"], p["rg"])
            if not raw:
                raise HTTPException(404, "Bei MusicBrainz gibt es für dieses Album kein Cover.")
        else:
            from urllib.parse import urlparse
            u = urlparse(str(body.get("url") or ""))
            if u.scheme != "https" or not (u.hostname or "").endswith(_COVER_HOSTS):
                raise HTTPException(400, "Bildadresse nicht erlaubt")

            def fetch():
                req = urllib.request.Request(u.geturl(), headers={"User-Agent": "BulldogBeats/1.0"})
                with urllib.request.urlopen(req, timeout=20) as r:
                    return r.read(15_000_000)
            raw = await anyio.to_thread.run_sync(fetch)
            quelle = "Bild von " + (u.hostname or "")
    else:
        raw = await request.body()
    if not raw or len(raw) > 15_000_000:
        raise HTTPException(400, "Kein Bild oder Bild zu groß")
    from PIL import Image
    try:
        img = Image.open(io.BytesIO(raw)).convert("RGB")
    except Exception:
        raise HTTPException(400, "Das ist kein lesbares Bild.")
    img.thumbnail((1200, 1200), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=90, optimize=True)
    jpeg = buf.getvalue()

    def old_cover() -> bytes | None:
        for d in sorted({os.path.dirname(r["path"]) for r in rows}):
            try:
                with open(os.path.join(d, "cover.jpg"), "rb") as f:
                    return f.read()
            except OSError:
                pass
        return tagwrite.get_picture(rows[0]["path"], rows[0]["format"])
    before = await anyio.to_thread.run_sync(old_cover)
    a = con.execute("SELECT title, artist FROM albums WHERE id=?", (aid,)).fetchone()

    def write_all():
        dirs = sorted({os.path.dirname(r["path"]) for r in rows})
        for d in dirs:
            with open(os.path.join(d, "cover.jpg"), "wb") as f:
                f.write(jpeg)
        errors = []
        if embed:
            for r in rows:
                try:
                    tagwrite.set_picture(r["path"], r["format"], jpeg, img.width, img.height)
                except Exception as e:  # noqa: BLE001
                    errors.append(f"{os.path.basename(r['path'])}: {e}")
        scanner.reread([r["path"] for r in rows])
        return errors
    errors = await anyio.to_thread.run_sync(write_all)
    try:
        folder = changelog.rel(scanner.album_dir(os.path.dirname(rows[0]["path"])))
        changelog.log_cover(folder, a and a[0], a and a[1], jpeg, before, embed, quelle, [r["path"] for r in rows])
    except Exception:  # noqa: BLE001
        log.exception("Änderungsprotokoll (Cover)")
    with db.writing() as w:
        m = w.execute("SELECT data FROM album_mb WHERE album_id=?", (aid,)).fetchone()
        if m:
            d = json.loads(m[0])
            d.pop("cover", None)
            w.execute("UPDATE album_mb SET data=? WHERE album_id=?", (json.dumps(d, ensure_ascii=False), aid))
    _bump_version()
    new_id = con.execute("SELECT album_id FROM tracks WHERE id=?", (rows[0]["id"],)).fetchone()
    return {"ok": not errors, "errors": errors, "album_id": new_id[0] if new_id else aid, "size": img.width}


@app.get("/api/album/{aid}/related")
def album_related(aid: str):
    """Alben aus demselben oder einem benachbarten Ordner (CD-Boxen, Sampler mit Einzeltiteln)."""
    con = db.connect()
    dirs = {r[0] for r in con.execute("SELECT DISTINCT dir FROM tracks WHERE album_id=?", (aid,))}
    if not dirs:
        raise HTTPException(404, "Album nicht gefunden")
    roots = {str(p).rstrip("/") for p in config.MUSIC_DIRS}
    me = con.execute("SELECT artist FROM albums WHERE id=?", (aid,)).fetchone()
    my_dirs = {scanner.album_dir(d) for d in dirs}
    found = {}

    def add(r, same):
        if r["id"] not in found or same:
            found[r["id"]] = {"id": r["id"], "title": r["title"], "artist": r["artist"], "year": r["year"],
                              "count": r["track_count"], "folder": os.path.basename(r["d"]), "same": same}
    q = ("SELECT a.id, a.title, a.artist, a.year, a.track_count, MIN(t.dir) AS d FROM tracks t JOIN albums a ON a.id=t.album_id "
         "WHERE (t.dir=? OR substr(t.dir, 1, ?)=?) AND a.id<>? GROUP BY a.id")
    for ad in my_dirs:
        pre = ad.rstrip("/") + "/"
        for r in con.execute(q, (ad, len(pre), pre, aid)):
            add(r, True)
        # Nachbarordner (z. B. "Teil 1"/"Teil 2" einer Box): nur bei gleichem Interpreten
        # oder ähnlichem Ordnernamen, damit nicht ein ganzer Sammelordner auftaucht
        parent = os.path.dirname(ad.rstrip("/"))
        if parent.rstrip("/") in roots:
            continue
        mine = scanner.norm(os.path.basename(ad))
        pre = parent.rstrip("/") + "/"
        for r in con.execute(q, (parent, len(pre), pre, aid)):
            other = scanner.norm(os.path.basename(scanner.album_dir(r["d"])))
            common = len(os.path.commonprefix([mine, other]))
            if (me and me["artist"] == r["artist"] and not scanner.is_various(r["artist"])) or common >= 6:
                add(r, False)
    return {"albums": sorted(found.values(), key=lambda x: (x["folder"], x["title"]))[:60]}


def _mb_summary(d: dict | None) -> str | None:
    if not d:
        return None
    parts = (["Cover"] if d.get("cover") else []) + ([f"Jahr {d['year']}"] if d.get("year") else []) \
        + ([f"{len(d['tracks'])} Liedtitel"] if d.get("tracks") else [])
    return "von MusicBrainz: " + (", ".join(parts) or "nichts")


@app.delete("/api/album/{aid}/mb")
def mb_undo(aid: str):
    old = _mb_over(aid).get(aid)
    _mb_remove(aid)
    changelog.log_album(aid, "musicbrainz", _mb_summary(old), None)
    return {"ok": True}


def _mb_remove(aid: str):
    with db.writing() as w:
        w.execute("DELETE FROM album_mb WHERE album_id=?", (aid,))
    f = config.DATA_DIR / "covers" / "mb" / f"{aid}.jpg"
    if f.exists():
        f.unlink()
    _bump_version()
    return {"ok": True}


@app.get("/api/shared/{key:path}")
def shared_get(key: str, days: float = 7):
    """Gemerkte Spotify-/Tidal-Antwort, damit nicht jedes Gerät neu fragen muss."""
    r = db.connect().execute("SELECT data, fetched FROM shared_cache WHERE key=?", (key,)).fetchone()
    if not r or time.time() - r[1] > days * 86400:
        raise HTTPException(404, "nicht gemerkt")
    return Response(r[0], media_type="application/json")


@app.put("/api/shared/{key:path}")
async def shared_put(key: str, request: Request):
    body = await request.body()
    if len(body) > 2_000_000 or not key.startswith(("sp:", "td:")):
        raise HTTPException(400, "zu groß oder unbekannt")
    json.loads(body)
    with db.writing() as w:
        w.execute("INSERT OR REPLACE INTO shared_cache VALUES(?,?,?)", (key, body.decode("utf-8"), time.time()))
    return {"ok": True}


@app.get("/api/lyrics")
def get_lyrics(artist: str, title: str, album: str = "", duration: float = 0, track: int | None = None):
    path = None
    if track:
        r = db.connect().execute("SELECT path FROM tracks WHERE id=?", (track,)).fetchone()
        path = r[0] if r else None
    return lyrics.find(artist, title, album, duration, path)


@app.get("/api/lyrics/de")
def get_translation(artist: str, title: str):
    return lyrics.translate(artist, title)


def _track_out(r, gains: dict | None = None) -> dict:
    g = (gains or {}).get(r["id"])
    return {"rg": g, "id": r["id"], "title": r["title"], "artist": r["artist"], "album": r["album"],
            "album_id": r["album_id"], "disc": r["disc"], "track": r["track"], "format": r["format"],
            "duration": r["duration"], "bitrate": r["bitrate"], "samplerate": r["samplerate"],
            "bitdepth": r["bitdepth"], "year": r["year"], "disc_name": scanner.disc_label(r["dir"])}


@app.get("/api/album/{aid}")
def album(aid: str):
    con = db.connect()
    a = con.execute("SELECT * FROM albums WHERE id=?", (aid,)).fetchone()
    if not a:
        raise HTTPException(404, "Album nicht gefunden")
    rows = con.execute(
        "SELECT * FROM tracks WHERE album_id=? ORDER BY format, COALESCE(disc,1), COALESCE(track,999), path",
        (aid,)).fetchall()
    ov = _mb_over(aid).get(aid) or {}
    sources: dict[str, list] = {}
    gains = loudness.gains(rows)
    for r in rows:
        t = _track_out(r, gains)
        fix = (ov.get("tracks") or {}).get(str(r["id"]))
        if fix:
            t.update({k: v for k, v in fix.items() if v})
        sources.setdefault(r["format"], []).append(t)
    out = _album_out(a, ov)
    out.update(genre=a["genre"], duration=a["duration"], sources=sources,
               discs=len({(t["disc"] or 1) for t in rows if t["format"] == (out["formats"] or ["FLAC"])[0]}))
    return out


@app.get("/api/artist")
def artist(name: str):
    con = db.connect()
    own = con.execute("SELECT * FROM albums WHERE artist=? ORDER BY year", (name,)).fetchall()
    own_ids = {r["id"] for r in own}
    appear = con.execute(
        "SELECT DISTINCT a.* FROM tracks t JOIN albums a ON a.id=t.album_id "
        "WHERE t.artist=? OR t.artist LIKE ? ORDER BY a.year", (name, f"%{name}%")).fetchall()
    return {"name": name, "albums": [_album_out(r) for r in own],
            "appearances": [_album_out(r) for r in appear if r["id"] not in own_ids]}


@app.get("/api/search")
def search(q: str, limit: int = 60):
    tokens = re.findall(r"\w+", q, flags=re.U)
    if not tokens:
        return {"albums": [], "tracks": []}
    match = " ".join(f'"{t}"*' for t in tokens)
    con = db.connect()
    album_ids = [r[0] for r in con.execute(
        "SELECT ref FROM search WHERE search MATCH ? AND kind='album' ORDER BY rank LIMIT ?", (match, limit))]
    track_ids = [int(r[0]) for r in con.execute(
        "SELECT ref FROM search WHERE search MATCH ? AND kind='track' ORDER BY rank LIMIT ?", (match, limit * 3))]
    albums_out = []
    if album_ids:
        rows = {r["id"]: r for r in con.execute(
            f"SELECT * FROM albums WHERE id IN ({','.join('?' * len(album_ids))})", album_ids)}
        albums_out = [_album_out(rows[i]) for i in album_ids if i in rows]
    tracks_out = []
    if track_ids:
        rows = {r["id"]: r for r in con.execute(
            f"SELECT * FROM tracks WHERE id IN ({','.join('?' * len(track_ids))})", track_ids)}
        gains = loudness.gains(rows.values(), album=False)  # nur Treffer, nicht das ganze Album
        tracks_out = [_track_out(rows[i], gains) for i in track_ids if i in rows]
    return {"albums": albums_out, "tracks": tracks_out}


# ---------------------------------------------------------------- Cover

def _embedded_picture(path: str) -> bytes | None:
    try:
        if path.lower().endswith(".flac"):
            from mutagen.flac import FLAC
            pics = FLAC(path).pictures
        else:
            from mutagen.id3 import ID3
            pics = ID3(path).getall("APIC")
    except Exception:
        return None
    if not pics:
        return None
    front = [p for p in pics if getattr(p, "type", 0) == 3]
    return (front or pics)[0].data


@app.get("/api/cover/{aid}")
def cover(aid: str, s: int = 300):
    size = min(COVER_SIZES, key=lambda x: abs(x - s))
    con = db.connect()
    a = con.execute("SELECT cover_path, cover_track FROM albums WHERE id=?", (aid,)).fetchone()
    if not a:
        raise HTTPException(404)
    ov = _mb_over(aid).get(aid) or {}
    mb_cover = config.DATA_DIR / "covers" / "mb" / f"{aid}.jpg"
    src = str(mb_cover) if ov.get("cover") and mb_cover.exists() else a["cover_path"]
    if not src and a["cover_track"]:
        t = con.execute("SELECT path FROM tracks WHERE id=?", (a["cover_track"],)).fetchone()
        src = t["path"] if t else None
    if not src or not os.path.exists(src):
        raise HTTPException(404, "kein Cover")
    key = hashlib.sha1(f"{src}|{os.path.getmtime(src)}|{size}".encode()).hexdigest()[:20]
    cached = config.DATA_DIR / "covers" / f"{aid}_{key}.jpg"
    headers = {"Cache-Control": "public, max-age=604800"}
    if cached.exists():
        return FileResponse(cached, media_type="image/jpeg", headers=headers)
    data = open(src, "rb").read() if (a["cover_path"] or src == str(mb_cover)) else _embedded_picture(src)
    if not data:
        raise HTTPException(404, "kein Cover")
    from PIL import Image
    try:
        img = Image.open(io.BytesIO(data))
        img = img.convert("RGB")
        img.thumbnail((size, size), Image.LANCZOS)
        img.save(cached, "JPEG", quality=86, optimize=True)
    except Exception:
        raise HTTPException(404, "Cover nicht lesbar")
    return FileResponse(cached, media_type="image/jpeg", headers=headers)


# ---------------------------------------------------------------- Streaming

async def _file_range(path: str, start: int, end: int, chunk: int = 256 * 1024):
    """Liest die Datei stückweise. Asynchron, damit ein langsamer oder pausierter
    Browser keinen Server-Thread blockiert (sonst hängt nach vielen Liedern die ganze App)."""
    f = await anyio.to_thread.run_sync(open, path, "rb")
    try:
        await anyio.to_thread.run_sync(f.seek, start)
        left = end - start + 1
        while left > 0:
            data = await anyio.to_thread.run_sync(f.read, min(chunk, left))
            if not data:
                break
            left -= len(data)
            yield data
    finally:
        f.close()


@app.api_route("/api/stream/{tid}", methods=["GET", "HEAD"])
def stream(tid: int, request: Request):
    r = db.connect().execute("SELECT path, format FROM tracks WHERE id=?", (tid,)).fetchone()
    if not r or not os.path.exists(r["path"]):
        raise HTTPException(404, "Titel nicht gefunden")
    path, size = r["path"], os.path.getsize(r["path"])
    mime = MIME.get(r["format"], "application/octet-stream")
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=86400"}
    rng = request.headers.get("range")
    start, end, code = 0, size - 1, 200
    if rng:
        m = re.match(r"bytes=(\d*)-(\d*)", rng)
        if m:
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            elif m.group(2):  # letzte N Bytes
                start = max(0, size - int(m.group(2)))
            end = min(end, size - 1)
            if start > end:
                return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
            code = 206
            headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    headers["Content-Length"] = str(end - start + 1)
    if request.method == "HEAD":
        return Response(status_code=code, headers=headers, media_type=mime)
    return StreamingResponse(_file_range(path, start, end), status_code=code, headers=headers, media_type=mime)


# ---------------------------------------------------------------- Aufräumliste

_DUP_SUFFIX = re.compile(r"\s*[\(\[]\s*\d+\s*[\)\]]$|\s+(?:copy|kopie)(?:\s*\d+)?$", re.I)


@app.get("/api/cleanup")
def cleanup():
    """Alben ohne Cover, ohne Jahr, mögliche Duplikate und Dateien, die sich nicht lesen lassen."""
    con = db.connect()
    ov = _mb_over()
    all_albums = con.execute("SELECT * FROM albums").fetchall()
    albums = [r for r in all_albums if (r["kind"] or "") != "single"]
    brief = lambda r, **kw: {"id": r["id"], "title": r["title"], "artist": r["artist"], "year": (ov.get(r["id"]) or {}).get("year") or r["year"],
                             "formats": (r["formats"] or "").split(","), "tracks": r["track_count"], **kw}
    no_cover = [brief(r) for r in albums if not (r["cover_path"] or r["cover_track"] or (ov.get(r["id"]) or {}).get("cover"))]
    no_year = [brief(r) for r in albums if not (r["year"] or (ov.get(r["id"]) or {}).get("year"))]

    # Duplikate 1: dasselbe Album unter leicht anderem Namen (z. B. "Kaiser, Roland" / "Roland Kaiser")
    loose = lambda s: " ".join(sorted(scanner.norm(s).split()))
    by_key: dict[tuple, list] = {}
    for r in albums:
        by_key.setdefault((loose(r["artist"]), loose(r["title"])), []).append(r)
    dup_albums = [[brief(r) for r in g] for g in by_key.values() if len(g) > 1]

    # Duplikate 2: Titel doppelt im selben Album (gleiche CD, gleicher Titel, gleiches Format)
    seen: dict[tuple, list] = {}
    for t in con.execute("SELECT id, path, album_id, format, disc, track, title, artist FROM tracks WHERE album_id IS NOT NULL"):
        title = _DUP_SUFFIX.sub("", scanner.norm(t["title"]))
        seen.setdefault((t["album_id"], t["format"], t["disc"] or 1, title, scanner.norm(t["artist"])), []).append(t)
    names = {r["id"]: r for r in all_albums}
    dup_tracks: dict[str, dict] = {}
    for (aid, fmt, disc, _, _a), ts in seen.items():
        if len(ts) < 2 or aid not in names or names[aid]["kind"] == "single":
            continue
        entry = dup_tracks.setdefault(aid, brief(names[aid], files=[]))
        entry["files"].append([{"id": t["id"], "title": t["title"], "track": t["track"], "disc": disc, "format": fmt,
                                "file": os.path.basename(t["path"])} for t in ts])

    # Nicht lesbar: Tags kaputt (beim Einlesen) oder Ton kaputt (beim Messen der Lautheit)
    album_of = {t["path"]: t["album_id"] for t in con.execute("SELECT path, album_id FROM tracks")}
    roots = [str(d).rstrip("/") + "/" for d in config.MUSIC_DIRS]

    def rel(p: str) -> str:
        return next((p[len(r):] for r in roots if p.startswith(r)), p)

    bad = [{"file": rel(r["path"]), "error": r["error"], "album_id": album_of.get(r["path"]), "kind": "tags"}
           for r in con.execute("SELECT * FROM bad_files ORDER BY path")]
    bad += [{"file": rel(r["path"]), "error": r["error"], "album_id": album_of.get(r["path"]), "kind": "audio"}
            for r in con.execute("SELECT * FROM loudness WHERE error IS NOT NULL ORDER BY path") if r["path"] in album_of]
    merged_bad: dict[str, dict] = {}
    for b in bad:  # dieselbe Datei nur einmal, Fehler zusammen
        err = b["error"] or ""
        for r in roots:
            err = err.replace(r, "")
        b["error"] = err.replace(b["file"], "").strip(" '") or "nicht lesbar"
        m = merged_bad.setdefault(b["file"], {**b, "errors": []})
        m["errors"].append({"kind": b["kind"], "error": b["error"]})
    bad = list(merged_bad.values())
    for b in bad:
        a = names.get(b["album_id"])
        b["album"] = f'{a["artist"]} – {a["title"]}' if a else None
    key = lambda a: (scanner.norm(a["artist"]), scanner.norm(a["title"]))
    return {"no_cover": sorted(no_cover, key=key), "no_year": sorted(no_year, key=key),
            "dup_albums": sorted(dup_albums, key=lambda g: key(g[0])),
            "dup_tracks": sorted(dup_tracks.values(), key=key), "bad_files": bad,
            "loudness": {**loudness.state}}


# ---------------------------------------------------------------- Einstellungen (für alle Geräte)

# Was im Browser unter bb.<name> liegt und auf dem Server mitgespeichert wird.
# Spotify-/Tidal-Anmeldungen bleiben bewusst nur im Browser.
SETTING_KEYS = ("sort", "filter", "source", "volume", "rg", "rgPre", "xfade", "xfAlbum", "theme",
                "stageMode", "stageAuto", "lyricsDe")


def _settings() -> dict:
    return {k: json.loads(v) for k, v in db.connect().execute("SELECT key, value FROM settings")}


def _import_settings() -> None:
    """Neuer Server mit leerer Datenbank: Einstellungen aus meine-aenderungen/einstellungen.json übernehmen."""
    try:
        if db.connect().execute("SELECT 1 FROM settings LIMIT 1").fetchone():
            return
        saved = {k: v for k, v in changelog.read_settings().items() if k in SETTING_KEYS}
        if saved:
            with db.writing() as w:
                w.executemany("INSERT OR REPLACE INTO settings VALUES(?,?,?)",
                              [(k, json.dumps(v, ensure_ascii=False), time.time()) for k, v in saved.items()])
    except Exception:  # noqa: BLE001
        log.exception("Einstellungen übernehmen")


@app.get("/api/settings")
def settings_get():
    return JSONResponse(_settings(), headers={"Cache-Control": "no-store"})


@app.put("/api/settings")
async def settings_put(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Erwartet: {name: wert}")
    vals = {k: v for k, v in body.items() if k in SETTING_KEYS}
    if len(json.dumps(vals)) > 200_000:
        raise HTTPException(400, "zu groß")
    with db.writing() as w:
        for k, v in vals.items():
            if v is None:
                w.execute("DELETE FROM settings WHERE key=?", (k,))
            else:
                w.execute("INSERT OR REPLACE INTO settings VALUES(?,?,?)", (k, json.dumps(v, ensure_ascii=False), time.time()))
    all_vals = _settings()
    await anyio.to_thread.run_sync(changelog.write_settings, all_vals)
    return {"ok": True, "saved": list(vals)}


# ---------------------------------------------------------------- Änderungsprotokoll

def _change_label(e: dict) -> str:
    return changelog.FIELD_NAMES.get(e.get("feld"), e.get("feld") or "")


@app.get("/api/aenderungen")
def changes_list(limit: int = 400, q: str = ""):
    es = [e for e in changelog.entries() if e.get("art") != "erneut-angewendet"]
    if q:
        ql = q.lower()
        es = [e for e in es if ql in json.dumps(e, ensure_ascii=False).lower()]
    es.reverse()
    out = []
    for e in es[:limit]:
        x = {k: v for k, v in e.items() if k not in ("daten", "_datei")}
        x["feld_name"] = _change_label(e)
        x["undo"] = not e.get("rueckgaengig") and e.get("art") in ("tag", "cover", "art", "kategorie") \
            or (e.get("art") == "musicbrainz" and e.get("neu") and not e.get("rueckgaengig"))
        out.append(x)
    return {"total": len(es), "entries": out, "counts": changelog.counts()}


def _aid_for(e: dict, folder: str | None) -> str | None:
    aid = e.get("album_id")
    con = db.connect()
    if aid and (aid.startswith("sp:") or con.execute("SELECT 1 FROM albums WHERE id=?", (aid,)).fetchone()):
        return aid
    return changelog.album_for_folder(folder) if folder else aid


@app.post("/api/aenderungen/{eid}/rueckgaengig")
async def change_undo(eid: str, force: bool = False):
    hit = changelog.find(eid)
    if not hit:
        raise HTTPException(404, "Diese Änderung gibt es nicht (mehr).")
    p, e = hit
    if e.get("rueckgaengig"):
        raise HTTPException(409, "Die Änderung ist schon rückgängig gemacht.")
    if scanner.state["running"] and e.get("art") in ("tag", "cover"):
        raise HTTPException(409, "Gerade wird die Musik eingelesen. Bitte gleich noch einmal versuchen.")
    art = e.get("art")
    folder = (changelog._read_json(p, {}) or {}).get("ordner")
    if art == "tag":
        path = changelog.absolute(e["datei"])
        fmt = config.AUDIO_EXT.get(os.path.splitext(path)[1].lower())
        if not os.path.exists(path) or not fmt:
            raise HTTPException(404, f"Die Datei {e['datei']} gibt es nicht mehr.")
        if not _writable(path):
            raise HTTPException(403, "Der Musikordner ist nur lesbar. Auf dem Server muss in der .env MUSIC_MODE=rw stehen.")
        cur = (await anyio.to_thread.run_sync(changelog.file_tags, path, fmt)).get(e["feld"], "")
        if cur != (e.get("neu") or "") and not force:
            raise HTTPException(409, f"In der Datei steht inzwischen „{cur or '(leer)'}“ statt „{e.get('neu') or '(leer)'}“. "
                                     f"Trotzdem auf „{e.get('alt') or '(leer)'}“ zurücksetzen?")
        old = db.connect().execute("SELECT album_id FROM tracks WHERE path=?", (path,)).fetchone()
        await anyio.to_thread.run_sync(tagwrite.write, path, fmt, {e["feld"]: e.get("alt") or ""})
        await anyio.to_thread.run_sync(scanner.reread, [path])
        new = db.connect().execute("SELECT album_id FROM tracks WHERE path=?", (path,)).fetchone()
        if old and new:
            _carry_album_meta({old[0]}, new[0])
        _bump_version()
    elif art == "cover":
        files = [changelog.absolute(f) for f in e.get("dateien") or []]
        if any(os.path.exists(f) and not _writable(f) for f in files):
            raise HTTPException(403, "Der Musikordner ist nur lesbar. Auf dem Server muss in der .env MUSIC_MODE=rw stehen.")
        prev = (changelog.base() / e["alt"]).read_bytes() if e.get("alt") and (changelog.base() / e["alt"]).exists() else None
        errors = await anyio.to_thread.run_sync(changelog.embed_cover, changelog.absolute(e["datei"]), prev,
                                                bool(e.get("eingebettet")), e.get("dateien"))
        _bump_version()
        if errors:
            log.warning("Cover rückgängig: %s", errors[:3])
    elif art in ("art", "kategorie", "musicbrainz"):
        aid = _aid_for(e, folder)
        if not aid:
            raise HTTPException(404, "Das Album gibt es nicht mehr.")
        if art == "art":
            _set_kind(aid, e.get("alt") or "")
        elif art == "kategorie":
            alt = e.get("alt_id")
            ok = alt and db.connect().execute("SELECT 1 FROM categories WHERE id=?", (alt,)).fetchone()
            if alt and not ok:
                raise HTTPException(404, "Die alte Kategorie gibt es nicht mehr.")
            _album_category(aid, alt or None)
        else:
            if not e.get("neu"):
                raise HTTPException(400, "Bitte die MusicBrainz-Daten auf der Albumseite neu übernehmen.")
            _mb_remove(aid)
        _bump_version()
    else:
        raise HTTPException(400, "Diese Änderung lässt sich nicht rückgängig machen.")
    changelog.mark_undone(eid)
    return {"ok": True}


@app.post("/api/aenderungen/pruefen")
def reapply_check(ausgangsstand: bool = False):
    """Vorschau für „Änderungen erneut anwenden“ starten (läuft im Hintergrund)."""
    if changelog.reapply_state["running"]:
        return {"started": False}
    threading.Thread(target=changelog.run_plan, args=(ausgangsstand,), daemon=True, name="reapply-plan").start()
    return {"started": True}


@app.get("/api/aenderungen/pruefen")
def reapply_status(limit: int = 3000):
    st = changelog.reapply_state
    items = st.get("items")
    return {k: v for k, v in st.items() if k != "items"} | (
        {"count": len(items), "items": items[:limit],
         "files": len({i["datei"] for i in items if i["feld"] != "cover"}),
         "missing": sum(1 for i in items if i.get("fehlt"))} if items is not None else {"count": None})


@app.post("/api/aenderungen/anwenden")
async def reapply_apply(request: Request):
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    if changelog.reapply_state["running"] or changelog.reapply_state.get("items") is None:
        raise HTTPException(409, "Bitte zuerst die Vorschau erstellen.")
    if scanner.state["running"]:
        raise HTTPException(409, "Gerade wird die Musik eingelesen. Bitte gleich noch einmal versuchen.")
    items = changelog.reapply_state["items"]
    nrs = body.get("nrs")
    chosen = [i for i in items if nrs is None or i["nr"] in set(nrs)]
    locked = [i["datei"] for i in chosen if i["feld"] != "cover" and not i.get("fehlt")
              and os.path.exists(changelog.absolute(i["datei"])) and not _writable(changelog.absolute(i["datei"]))]
    if locked:
        raise HTTPException(403, "Der Musikordner ist nur lesbar. Auf dem Server muss in der .env MUSIC_MODE=rw stehen.")
    res = await anyio.to_thread.run_sync(changelog.apply_items, set(nrs) if nrs is not None else None)
    _bump_version()
    return res


# ---------------------------------------------------------------- Sicherung

@app.get("/api/sicherung")
def backup_status():
    return backup.status()


@app.post("/api/sicherung")
def backup_now():
    return {"started": backup.start_now()}


# ---------------------------------------------------------------- Oberfläche

@app.get("/sw.js")
def service_worker():
    return FileResponse(config.WEB_DIR / "sw.js", media_type="text/javascript",
                        headers={"Cache-Control": "no-cache"})


@app.get("/callback")
@app.get("/tidal-callback")
def spotify_callback():
    return FileResponse(config.WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"})


class _AppFiles(StaticFiles):
    """App-Dateien immer beim Server nachfragen lassen: sonst mischt der Browser
    nach einem Update alte und neue Dateien."""

    async def get_response(self, path, scope):
        res = await super().get_response(path, scope)
        res.headers.setdefault("Cache-Control", "no-cache")
        return res


app.mount("/", _AppFiles(directory=config.WEB_DIR, html=True), name="web")
