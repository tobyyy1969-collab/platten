"""Einzulesende Musikordner in der App wählen.

Der Server bindet einen Grundordner ein (MUSIK_BASIS in der .env, z. B. /mnt/musik,
im Container /music/basis). In der App wählt man darin einen oder mehrere Unterordner,
die eingelesen werden. Die Wahl steht in der App-Datenbank (Tabelle meta) und ersetzt
den FLAC-Ordner aus der .env. Ohne Wahl bleibt alles wie bisher (FLAC_DIR).
"""
import json
import os
from pathlib import Path

from . import config, db

KEY = "music_folders"

# Grundordner im Container und wie er auf dem Server heißt (nur zur Anzeige).
BASE = Path(os.environ.get("MUSIC_BASE", "/music/basis"))
BASE_HOST = os.environ.get("MUSIC_BASE_HOST", "").rstrip("/") or str(BASE)
DEFAULT_HOST = os.environ.get("FLAC_DIR_HOST", "")

# Ordner aus der .env (erster = FLAC-Ordner, danach z. B. MP3). Die Wahl in der App
# ersetzt nur den ersten.
ENV_DIRS: list[Path] = list(config.MUSIC_DIRS)


def base_ok() -> bool:
    try:
        return BASE.is_dir() and any(BASE.iterdir())
    except OSError:
        return False


def _clean(rel: str) -> str:
    """Relativen Pfad prüfen: kein "..", nichts außerhalb des Grundordners."""
    rel = str(rel or "").strip().strip("/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ValueError("Ungültiger Ordner")
    return "/".join(parts)


def chosen() -> list[str]:
    r = db.connect().execute("SELECT value FROM meta WHERE key=?", (KEY,)).fetchone()
    if not r:
        return []
    try:
        return [_clean(x) for x in json.loads(r[0]) if isinstance(x, str)]
    except (ValueError, TypeError):
        return []


def apply() -> None:
    """config.MUSIC_DIRS an die Wahl anpassen (an Ort und Stelle, andere Module halten die Liste)."""
    sel = chosen()
    dirs = [BASE / rel if rel else BASE for rel in sel] + ENV_DIRS[1:] if sel else list(ENV_DIRS)
    config.MUSIC_DIRS[:] = dirs


def save(folders: list[str]) -> list[str]:
    sel, seen = [], set()
    for f in folders:
        rel = _clean(f)
        if rel in seen:
            continue
        p = BASE / rel if rel else BASE
        if not p.is_dir():
            raise ValueError(f"Ordner nicht gefunden: {host_path(rel)}")
        seen.add(rel)
        sel.append(rel)
    # Ordner, die in einem anderen gewählten Ordner liegen, würden doppelt eingelesen.
    sel = [r for r in sel if not any(o != r and (o == "" or r.startswith(o + "/")) for o in sel)]
    with db.writing() as w:
        if sel:
            w.execute("INSERT OR REPLACE INTO meta VALUES(?, ?)", (KEY, json.dumps(sel, ensure_ascii=False)))
        else:
            w.execute("DELETE FROM meta WHERE key=?", (KEY,))
    apply()
    return sel


def host_path(rel: str) -> str:
    return f"{BASE_HOST}/{rel}" if rel else BASE_HOST


def listing(rel: str) -> dict:
    """Unterordner eines Ordners im Grundordner, mit grober Zahl der Musikdateien."""
    rel = _clean(rel)
    p = BASE / rel if rel else BASE
    if not p.is_dir():
        raise FileNotFoundError(rel)
    subs = []
    with os.scandir(p) as it:
        for e in it:
            if e.name.startswith((".", "@", "#")) or not e.is_dir(follow_symlinks=False):
                continue
            subs.append({"name": e.name, "path": f"{rel}/{e.name}" if rel else e.name})
    subs.sort(key=lambda s: s["name"].casefold())
    audio = 0
    try:
        with os.scandir(p) as it:
            audio = sum(1 for e in it if e.is_file() and os.path.splitext(e.name)[1].lower() in config.AUDIO_EXT
                        and not e.name.startswith("._"))
    except OSError:
        pass
    return {"path": rel, "host": host_path(rel), "folders": subs, "audio_here": audio,
            "parent": rel.rsplit("/", 1)[0] if "/" in rel else ("" if rel else None)}


def state() -> dict:
    sel = chosen()
    return {"base_ok": base_ok(), "base": BASE_HOST, "chosen": [{"path": r, "host": host_path(r)} for r in sel],
            "default": DEFAULT_HOST or str(ENV_DIRS[0]) if ENV_DIRS else "",
            "active": [str(d) for d in config.MUSIC_DIRS]}
