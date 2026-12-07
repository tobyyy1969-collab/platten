"""Nächtliche Sicherung und Spiegelung in die Cloud (rclone, z. B. Google Drive).

Jede Sicherung ist ein Archiv data/backup/bulldogbeats-sicherung-<Datum>_<Uhrzeit>.tar.gz mit
  bulldogbeats.db         Datenbank, über die SQLite-Backup-Funktion kopiert (sicher auch während die App läuft)
  meine-aenderungen/      Änderungsprotokoll, Cover, Ausgangsstand, Einstellungen
Die letzten 30 Archive bleiben liegen. Musik, .env, Zugangsschlüssel und rclone-Anmeldung sind nie dabei.

Wiederherstellen (bei gestoppter App), siehe README „Umzug und Wiederherstellung“:
  docker compose run --rm --no-deps bulldogbeats python -m app.backup wiederherstellen
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import os
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from pathlib import Path

from . import changelog, config

log = logging.getLogger("bulldogbeats.backup")

KEEP = int(os.environ.get("BACKUP_KEEP", "30"))
BACKUP_TIME = os.environ.get("BACKUP_TIME", "03:30")  # Ortszeit (TZ, Standard Europe/Berlin)
CLOUD_REMOTE = os.environ.get("CLOUD_REMOTE", "gdrive")
CLOUD_FOLDER = os.environ.get("CLOUD_FOLDER", "BulldogBeats-Sicherung")
CLOUD_MAX = int(float(os.environ.get("CLOUD_MAX_GB", "1")) * 1024 ** 3)
PREFIX = "bulldogbeats-sicherung-"

_lock = threading.Lock()


def backup_dir() -> Path:
    return config.DATA_DIR / "backup"


def rclone_conf() -> Path:
    return config.DATA_DIR / "rclone" / "rclone.conf"


def _state_file() -> Path:
    return backup_dir() / "status.json"


def _load_state() -> dict:
    try:
        return json.loads(_state_file().read_text("utf-8"))
    except (OSError, ValueError):
        return {}


state: dict = {"running": False, "phase": None, "backup": None, "cloud": None}


def _save_state() -> None:
    backup_dir().mkdir(parents=True, exist_ok=True)
    tmp = _state_file().with_suffix(".tmp")
    tmp.write_text(json.dumps({"backup": state["backup"], "cloud": state["cloud"]}, ensure_ascii=False, indent=1), "utf-8")
    os.replace(tmp, _state_file())


def _size(p: Path) -> int:
    if p.is_file():
        return p.stat().st_size
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) if p.is_dir() else 0


def archives() -> list[Path]:
    d = backup_dir()
    return sorted(d.glob(PREFIX + "*.tar.gz")) if d.is_dir() else []


# ---------------------------------------------------------------- Sichern

def _db_copy(dst: Path) -> None:
    src = sqlite3.connect(config.DATA_DIR / "bulldogbeats.db", timeout=60)
    out = sqlite3.connect(dst)
    try:
        src.backup(out)  # SQLite-Backup-Funktion: konsistent, auch während geschrieben wird
        # Spotify-/Tidal-Zwischenspeicher holt sich die App selbst wieder, das spart Platz in der Cloud
        out.execute("DELETE FROM shared_cache")
        out.commit()
        out.execute("VACUUM")
    finally:
        out.close()
        src.close()


def make_backup() -> dict:
    backup_dir().mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now(changelog.TZ).strftime("%Y-%m-%d_%H%M")
    target = backup_dir() / f"{PREFIX}{stamp}.tar.gz"
    with tempfile.TemporaryDirectory(dir=backup_dir()) as tmp:
        dbfile = Path(tmp) / "bulldogbeats.db"
        _db_copy(dbfile)
        part = target.with_suffix(".part")
        with tarfile.open(part, "w:gz") as tar:
            tar.add(dbfile, arcname="bulldogbeats.db")
            ma = changelog.base()
            if ma.is_dir():
                tar.add(ma, arcname="meine-aenderungen",
                        filter=lambda ti: None if ti.name.endswith(".tmp") else ti)
        os.replace(part, target)
    old = archives()[:-KEEP] if KEEP > 0 else []
    for p in old:
        p.unlink(missing_ok=True)
    return {"at": changelog.now_iso(), "ts": time.time(), "file": target.name, "size": target.stat().st_size,
            "count": len(archives()), "error": None}


# ---------------------------------------------------------------- Cloud

def rclone_ready() -> tuple[bool, str | None]:
    if not shutil.which("rclone"):
        return False, "rclone ist im Container nicht installiert (Image neu bauen: docker compose up -d --build)."
    if not rclone_conf().exists():
        return False, "Die Cloud ist noch nicht eingerichtet (siehe README „Cloud-Sicherung einrichten“)."
    return True, None


def _rclone(*args: str, timeout: int = 3600) -> subprocess.CompletedProcess:
    env = dict(os.environ, RCLONE_CONFIG=str(rclone_conf()), RCLONE_CACHE_DIR=str(rclone_conf().parent / "cache"))
    return subprocess.run(["rclone", *args], capture_output=True, text=True, timeout=timeout, env=env)


def upload_size() -> int:
    return _size(changelog.base()) + sum(p.stat().st_size for p in archives())


def mirror() -> dict:
    ok, why = rclone_ready()
    res = {"at": changelog.now_iso(), "ts": time.time(), "ok": False, "error": None, "size": upload_size(),
           "remote": f"{CLOUD_REMOTE}:{CLOUD_FOLDER}", "configured": ok}
    if not ok:
        res["error"] = why
        return res
    if res["size"] > CLOUD_MAX:
        gb = lambda n: f"{n / 1024 ** 3:.2f}".replace(".", ",")  # noqa: E731
        res["error"] = (f"Nicht hochgeladen: Die Sicherung ist {gb(res['size'])} GB groß, erlaubt sind {gb(CLOUD_MAX)} GB. "
                        "Bitte in der .env weniger Stände behalten (BACKUP_KEEP) oder die Grenze anheben (CLOUD_MAX_GB).")
        return res
    remote = f"{CLOUD_REMOTE}:{CLOUD_FOLDER}"
    steps = [
        ("sync", str(changelog.base()), f"{remote}/meine-aenderungen", "--exclude", "*.tmp"),
        ("sync", str(backup_dir()), f"{remote}/backup", "--include", PREFIX + "*.tar.gz"),
    ]
    for step in steps:
        if step[0] == "sync" and not Path(step[1]).is_dir():
            continue
        try:
            p = _rclone(*step)
        except subprocess.TimeoutExpired:
            res["error"] = "Die Cloud hat nach einer Stunde nicht geantwortet."
            return res
        if p.returncode != 0:
            lines = [ln for ln in (p.stderr or "").strip().splitlines() if ln.strip()]
            res["error"] = "rclone: " + (" / ".join(lines[-3:]) or f"Fehlercode {p.returncode}")
            return res
    res["ok"] = True
    return res


# ---------------------------------------------------------------- Ablauf

def run(cloud: bool = True) -> dict:
    """Sichern und (falls eingerichtet) in die Cloud spiegeln."""
    if not _lock.acquire(blocking=False):
        return {"started": False, "reason": "läuft bereits"}
    state["running"] = True
    try:
        state["phase"] = "Sicherung wird erstellt"
        try:
            state["backup"] = make_backup()
        except Exception as e:  # noqa: BLE001
            log.exception("Sicherung")
            state["backup"] = dict(state.get("backup") or {}, error=str(e), failed_at=changelog.now_iso())
        _save_state()
        if cloud:
            state["phase"] = "Wird in die Cloud gespiegelt"
            try:
                state["cloud"] = mirror()
            except Exception as e:  # noqa: BLE001
                log.exception("Cloud")
                state["cloud"] = {"at": changelog.now_iso(), "ok": False, "error": str(e)}
            if state["cloud"].get("error"):
                log.warning("Cloud-Spiegelung: %s", state["cloud"]["error"])
            _save_state()
        return {"started": True}
    finally:
        state["running"] = False
        state["phase"] = None
        _lock.release()


def start_now() -> bool:
    if state["running"]:
        return False
    threading.Thread(target=run, daemon=True, name="backup-now").start()
    return True


def _next_run(now: dt.datetime) -> dt.datetime:
    h, m = (int(x) for x in BACKUP_TIME.split(":"))
    t = now.replace(hour=h, minute=m, second=0, microsecond=0)
    return t if t > now else t + dt.timedelta(days=1)


def loop() -> None:
    """Nächtlich sichern. Ist die letzte Sicherung älter als ein Tag (Server war aus), bald nach dem Start."""
    state.update(_load_state())
    state.setdefault("backup", None)
    state.setdefault("cloud", None)
    time.sleep(float(os.environ.get("BACKUP_START_DELAY", "120")))
    from . import scanner
    while scanner.state.get("running"):
        time.sleep(30)
    try:
        changelog.ensure_baseline()
    except Exception:  # noqa: BLE001
        log.exception("Ausgangsstand")
    last = (state.get("backup") or {}).get("ts") or 0
    if time.time() - last > 26 * 3600:
        run()
    while True:
        now = dt.datetime.now(changelog.TZ)
        time.sleep(max(60.0, (_next_run(now) - now).total_seconds()))
        run()


def status() -> dict:
    ok, why = rclone_ready()
    c = changelog.counts()
    last = state.get("backup")
    if not last and archives():  # z. B. nach dem Wiederherstellen auf einem neuen Server
        a = archives()[-1]
        last = {"at": dt.datetime.fromtimestamp(a.stat().st_mtime, changelog.TZ).isoformat(timespec="seconds"),
                "file": a.name, "size": a.stat().st_size, "count": len(archives())}
    return {"running": state["running"], "phase": state["phase"], "backup": last,
            "cloud": state.get("cloud"), "cloud_ready": ok, "cloud_hint": why,
            "remote": f"{CLOUD_REMOTE}:{CLOUD_FOLDER}", "cloud_max": CLOUD_MAX, "upload_size": upload_size(),
            "archives": [{"file": p.name, "size": p.stat().st_size} for p in reversed(archives())],
            "keep": KEEP, "time": BACKUP_TIME, "db_size": _size(config.DATA_DIR / "bulldogbeats.db"),
            "changes_size": _size(changelog.base()), "changes": c, "baseline": changelog.baseline_state}


# ---------------------------------------------------------------- Wiederherstellen (Kommandozeile)

def restore(archive: str | None = None, from_cloud: bool = True) -> None:
    """Datenbank und meine-aenderungen aus einem Archiv zurückholen. Nur bei gestoppter App aufrufen."""
    data = config.DATA_DIR
    backup_dir().mkdir(parents=True, exist_ok=True)
    if from_cloud and not archive:
        ok, why = rclone_ready()
        if not ok:
            print("Hinweis:", why, "– nehme die Archive, die schon in data/backup liegen.")
        else:
            remote = f"{CLOUD_REMOTE}:{CLOUD_FOLDER}"
            print(f"Hole Sicherungen aus {remote} …")
            p = _rclone("copy", f"{remote}/backup", str(backup_dir()), "--include", PREFIX + "*.tar.gz")
            if p.returncode != 0:
                sys.exit("rclone-Fehler: " + p.stderr.strip()[-500:])
    path = Path(archive) if archive else (archives()[-1] if archives() else None)
    if not path or not path.exists():
        sys.exit("Keine Sicherung gefunden (data/backup/bulldogbeats-sicherung-*.tar.gz).")
    print("Stelle wieder her aus:", path.name)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    with tempfile.TemporaryDirectory(dir=data) as tmp:
        with tarfile.open(path, "r:gz") as tar:
            tar.extractall(tmp, filter="data")
        t = Path(tmp)
        if (t / "bulldogbeats.db").exists():
            for suffix in ("", "-wal", "-shm"):
                old = data / f"bulldogbeats.db{suffix}"
                if old.exists():
                    old.rename(data / f"bulldogbeats.db{suffix}.vorher-{stamp}")
            shutil.move(str(t / "bulldogbeats.db"), data / "bulldogbeats.db")
            print("  Datenbank zurückgeholt (die alte heißt jetzt bulldogbeats.db.vorher-%s)" % stamp)
        if (t / "meine-aenderungen").is_dir():
            if changelog.base().exists():
                changelog.base().rename(data / f"meine-aenderungen.vorher-{stamp}")
            shutil.move(str(t / "meine-aenderungen"), changelog.base())
            print("  meine-aenderungen zurückgeholt")
    if from_cloud and not archive and rclone_ready()[0]:
        # Der Ordner in der Cloud kann jünger sein als das letzte Archiv
        remote = f"{CLOUD_REMOTE}:{CLOUD_FOLDER}"
        p = _rclone("copy", f"{remote}/meine-aenderungen", str(changelog.base()), "--update")
        if p.returncode == 0:
            print("  neueste Änderungen aus der Cloud ergänzt")
    print("Fertig. Jetzt starten: docker compose up -d")
    print("Falls die Musik-SSD aus einer älteren Sicherung stammt: in der App unter Sicherung → „Änderungen erneut anwenden“.")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "wiederherstellen":
        arg = sys.argv[2] if len(sys.argv) > 2 else None
        restore(arg, from_cloud=arg is None)
    elif cmd == "sichern":
        from . import db
        db.init()
        run()
        print(json.dumps({"backup": state["backup"], "cloud": state["cloud"]}, ensure_ascii=False, indent=1))
    else:
        print("Aufruf: python -m app.backup sichern | wiederherstellen [archiv.tar.gz]")
