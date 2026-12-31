"""Nächtliche Sicherung und Spiegelung in die Cloud (rclone, z. B. Google Drive).

Jede Sicherung ist ein Archiv data/backup/bulldogbeats-sicherung-<Datum>_<Uhrzeit>.tar.gz mit
  bulldogbeats.db         Datenbank, über die SQLite-Backup-Funktion kopiert (sicher auch während die App läuft)
  meine-aenderungen/      Änderungsprotokoll, Ausgangsstand, Einstellungen
Die letzten 30 Archive bleiben liegen. Bilder (eigene und von MusicBrainz übernommene Cover) liegen nur einmal
daneben in data/backup/bilder, sonst stünde jedes Bild in allen 30 Archiven.
Musik, .env, Zugangsschlüssel, die Spotify-Anmeldung des Servers und die rclone-Anmeldung sind nie dabei.

Danach kommt alles ein zweites Mal auf die Musikplatte (Ordner BulldogBeats-Sicherung), falls sie beschreibbar
und wirklich eine andere Platte ist, und auf Wunsch in die Cloud.

Wiederherstellen (bei gestoppter App), siehe README „Umzug und Wiederherstellung“:
  docker compose stop bulldogbeats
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

from . import changelog, config, db, folders

log = logging.getLogger("bulldogbeats.backup")

KEEP = int(os.environ.get("BACKUP_KEEP", "30"))
BACKUP_TIME = os.environ.get("BACKUP_TIME", "03:30")  # Ortszeit (TZ, Standard Europe/Berlin)
CLOUD_REMOTE = os.environ.get("CLOUD_REMOTE", "gdrive")
CLOUD_FOLDER = os.environ.get("CLOUD_FOLDER", "BulldogBeats-Sicherung")
CLOUD_MAX = int(float(os.environ.get("CLOUD_MAX_GB", "1")) * 1024 ** 3)
# Zweite Kopie: "auto" = Musikplatte, sonst ein Ordner im Container, "aus" = keine
COPY_TO = os.environ.get("BACKUP_KOPIE", "auto").strip() or "auto"
COPY_NAME = "BulldogBeats-Sicherung"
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


state: dict = {"running": False, "phase": None, "backup": None, "copy": None, "cloud": None}


def _save_state() -> None:
    backup_dir().mkdir(parents=True, exist_ok=True)
    tmp = _state_file().with_suffix(".tmp")
    tmp.write_text(json.dumps({k: state[k] for k in ("backup", "copy", "cloud")}, ensure_ascii=False, indent=1), "utf-8")
    os.replace(tmp, _state_file())


def _size(p: Path) -> int:
    if p.is_file():
        return p.stat().st_size
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) if p.is_dir() else 0


def archives(folder: Path | None = None) -> list[Path]:
    d = folder or backup_dir()
    return sorted(d.glob(PREFIX + "*.tar.gz")) if d.is_dir() else []


# ---------------------------------------------------------------- Sichern

def _check(con: sqlite3.Connection) -> None:
    r = con.execute("PRAGMA quick_check(1)").fetchone()
    if not r or r[0] != "ok":
        raise sqlite3.DatabaseError(r and r[0])


def _update_dir(src: Path, dst: Path) -> int:
    """Neue und geänderte Dateien kopieren, in dst nie etwas löschen."""
    n = 0
    for p in sorted(src.rglob("*")) if src.is_dir() else []:
        if not p.is_file() or p.name.endswith((".tmp", ".part")):
            continue
        q = dst / p.relative_to(src)
        a = p.stat()
        if q.exists():
            b = q.stat()
            if b.st_size == a.st_size and a.st_mtime <= b.st_mtime + 3:  # exFAT merkt sich Zeiten nur auf 2 s genau
                continue
        q.parent.mkdir(parents=True, exist_ok=True)
        tmp = q.with_name(q.name + ".tmp")
        shutil.copyfile(p, tmp)
        os.replace(tmp, q)
        n += 1
    return n


def _db_copy(dst: Path) -> None:
    src = sqlite3.connect(config.DATA_DIR / "bulldogbeats.db", timeout=60)
    out = sqlite3.connect(dst)
    try:
        src.backup(out)  # SQLite-Backup-Funktion: konsistent, auch während geschrieben wird
        # Spotify-/Tidal-Zwischenspeicher holt sich die App selbst wieder, das spart Platz
        out.execute("DELETE FROM shared_cache")
        # Zahlen der Seite „Verbindungen“ gelten nur für den Augenblick
        if out.execute("SELECT 1 FROM sqlite_master WHERE name='conn_events'").fetchone():
            out.execute("DELETE FROM conn_events")
        # Anmeldungen gehören in keine Sicherung: nach dem Wiederherstellen einmal neu „Server mit Spotify verbinden“
        out.execute("DELETE FROM meta WHERE key='spotify_server'")
        out.commit()
        _check(out)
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
                        filter=lambda ti: None if ti.name.endswith(".tmp") or ti.name == "meine-aenderungen/cover" else ti)
        os.replace(part, target)
    _update_dir(changelog.base() / "cover", backup_dir() / "bilder" / "cover")
    _update_dir(config.DATA_DIR / "covers" / "mb", backup_dir() / "bilder" / "mb")
    _prune()
    return {"at": changelog.now_iso(), "ts": time.time(), "file": target.name, "size": target.stat().st_size,
            "count": len(archives()), "error": None}


def _prune(folder: Path | None = None) -> None:
    for p in archives(folder)[:-KEEP] if KEEP > 0 else []:
        p.unlink(missing_ok=True)


# ---------------------------------------------------------------- Zweite Kopie auf der Musikplatte

def copy_dir() -> tuple[Path | None, str | None]:
    """Ordner für die zweite Kopie und, falls es keinen gibt, warum nicht."""
    if COPY_TO.lower() in ("aus", "0", "off"):
        return None, "Ausgeschaltet (BACKUP_KOPIE=aus)."
    if COPY_TO != "auto":
        return Path(COPY_TO), None
    try:
        here = config.DATA_DIR.stat().st_dev
    except OSError as e:
        return None, str(e)
    readonly = False
    for d in [folders.BASE, *folders.ENV_DIRS]:
        try:
            # Gleiche Platte wie data/: keine echte zweite Kopie, oder die Musikplatte ist gerade nicht eingebunden
            if not d.is_dir() or d.stat().st_dev == here:
                continue
        except OSError:
            continue
        if os.access(d, os.W_OK):
            return d / COPY_NAME, None
        readonly = True
    return None, ("Die Musikplatte ist für die App nur lesbar (MUSIC_MODE=rw in der .env)." if readonly
                  else "Keine zweite Platte gefunden. Ist die Musikplatte angeschlossen?")


def copy_out() -> dict:
    d, why = copy_dir()
    res = {"at": changelog.now_iso(), "ts": time.time(), "ok": False, "error": why, "folder": _host_name(d)}
    if d:
        _update_dir(backup_dir() / "bilder", d / "bilder")
        new = archives()
        have = {p.name: p.stat().st_size for p in archives(d)}
        for p in new:
            if have.get(p.name) != p.stat().st_size:
                d.mkdir(parents=True, exist_ok=True)
                tmp = d / (p.name + ".part")
                shutil.copyfile(p, tmp)
                os.replace(tmp, d / p.name)
        _prune(d)
        res.update(ok=True, count=len(archives(d)))
    return res


def _host_name(d: Path | None) -> str | None:
    """Ordner so nennen, wie er auf dem Server heißt."""
    if not d:
        return None
    for inside, host in ((folders.BASE, folders.BASE_HOST), (folders.ENV_DIRS[0] if folders.ENV_DIRS else None, folders.DEFAULT_HOST)):
        if inside and host and d.is_relative_to(inside):
            return f"{host}/{d.relative_to(inside)}"
    return str(d)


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
    return (_size(changelog.base()) - _size(changelog.base() / "cover") + _size(backup_dir() / "bilder")
            + sum(p.stat().st_size for p in archives()))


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
    # "sync" löscht in der Cloud, was hier fehlt. Das darf nur alte Archive treffen, nie die Cloud eines
    # Servers leeren, der gerade neu aufgesetzt wurde. Deshalb erst, wenn hier alle Stände liegen.
    full = "sync" if 0 < KEEP <= len(archives()) else "copy"
    steps = [
        ("copy", str(changelog.base()), f"{remote}/meine-aenderungen", "--exclude", "*.tmp", "--exclude", "/cover/**"),
        ("copy", str(backup_dir() / "bilder"), f"{remote}/backup/bilder", "--exclude", "*.tmp"),
        (full, str(backup_dir()), f"{remote}/backup", "--include", "/" + PREFIX + "*.tar.gz"),
    ]
    for step in steps:
        if not Path(step[1]).is_dir():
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

def _older_elsewhere() -> str | None:
    """Neu aufgesetzter Server: Hier liegt noch kein Archiv, aber auf der Musikplatte oder in der Cloud schon.
    Dann nicht von selbst sichern, sonst wäre der leere Stand der neueste und verdrängte nach und nach die guten."""
    if archives():
        return None
    d = copy_dir()[0]
    where = "auf der Musikplatte" if d and archives(d) else None
    if not where and rclone_ready()[0]:
        try:
            p = _rclone("lsf", f"{CLOUD_REMOTE}:{CLOUD_FOLDER}/backup", "--include", "/" + PREFIX + "*.tar.gz", timeout=120)
            where = "in der Cloud" if p.stdout.strip() else None
        except (OSError, subprocess.TimeoutExpired):
            pass
    return where and (f"Pausiert: Dieser Server ist neu, aber {where} liegt eine frühere Sicherung. Bitte zuerst wiederherstellen "
                      "(README „Umzug und Wiederherstellung“) oder mit „Jetzt sichern“ bewusst neu anfangen.")


def run(cloud: bool = True, auto: bool = False) -> dict:
    """Sichern, zweite Kopie anlegen und (falls eingerichtet) in die Cloud spiegeln."""
    if auto and (why := _older_elsewhere()):
        log.warning(why)
        state["backup"] = {"error": why, "failed_at": changelog.now_iso()}
        return {"started": False, "reason": why}
    if not _lock.acquire(blocking=False):
        return {"started": False, "reason": "läuft bereits"}
    state["running"] = True
    try:
        state["phase"] = "Sicherung wird erstellt"
        try:
            state["backup"] = make_backup()
        except Exception as e:  # noqa: BLE001
            log.exception("Sicherung")
            why = str(e)
            if isinstance(e, sqlite3.DatabaseError) and not isinstance(e, sqlite3.OperationalError):
                why = f"Die Datenbank ist beschädigt. Die älteren Sicherungen bleiben liegen. ({e})"
            state["backup"] = dict(state.get("backup") or {}, error=why, failed_at=changelog.now_iso())
        _save_state()
        state["phase"] = "Wird auf die Musikplatte kopiert"
        try:
            state["copy"] = copy_out()
        except Exception as e:  # noqa: BLE001
            log.exception("Zweite Kopie")
            state["copy"] = {"at": changelog.now_iso(), "ok": False, "error": str(e), "folder": _host_name(copy_dir()[0])}
        _save_state()
        if cloud and rclone_ready()[0]:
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
        run(auto=True)
    while True:
        now = dt.datetime.now(changelog.TZ)
        wait = max(60.0, (_next_run(now) - now).total_seconds())
        if (state.get("backup") or {}).get("error"):  # ging schief: nicht erst morgen wieder versuchen
            wait = min(wait, 2 * 3600)
        time.sleep(wait)
        run(auto=True)


def status() -> dict:
    ok, why = rclone_ready()
    c = changelog.counts()
    last = state.get("backup")
    if not last and archives():  # z. B. nach dem Wiederherstellen auf einem neuen Server
        a = archives()[-1]
        last = {"at": dt.datetime.fromtimestamp(a.stat().st_mtime, changelog.TZ).isoformat(timespec="seconds"),
                "ts": a.stat().st_mtime, "file": a.name, "size": a.stat().st_size, "count": len(archives())}
    return {"running": state["running"], "phase": state["phase"], "backup": last,
            "stale": bool(last and last.get("ts") and time.time() - last["ts"] > 50 * 3600),
            "copy": state.get("copy"), "cloud": state.get("cloud"), "cloud_ready": ok, "cloud_hint": why,
            "remote": f"{CLOUD_REMOTE}:{CLOUD_FOLDER}", "cloud_max": CLOUD_MAX, "upload_size": upload_size(),
            "archives": [{"file": p.name, "size": p.stat().st_size} for p in reversed(archives())],
            "keep": KEEP, "time": BACKUP_TIME, "db_size": sum(_size(config.DATA_DIR / f"bulldogbeats.db{x}") for x in ("", "-wal")),
            "changes_size": _size(changelog.base()), "changes": c, "baseline": changelog.baseline_state}


# ---------------------------------------------------------------- Wiederherstellen (Kommandozeile)

def restore(archive: str | None = None, from_cloud: bool = True) -> None:
    """Datenbank und meine-aenderungen aus einem Archiv zurückholen. Nur bei gestoppter App aufrufen."""
    data = config.DATA_DIR
    backup_dir().mkdir(parents=True, exist_ok=True)
    if from_cloud and not archive:
        ok, why = rclone_ready()
        if not ok:
            print("Hinweis:", why, "– nehme die Archive aus data/backup und von der Musikplatte.")
        else:
            remote = f"{CLOUD_REMOTE}:{CLOUD_FOLDER}"
            print(f"Hole Sicherungen aus {remote} …")
            p = _rclone("copy", f"{remote}/backup", str(backup_dir()))
            if p.returncode != 0:
                sys.exit("rclone-Fehler: " + p.stderr.strip()[-500:])
    second = copy_dir()[0]
    if not archive and second and second.is_dir():
        print("Hole Sicherungen von der Musikplatte …")
        _update_dir(second, backup_dir())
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
            con = sqlite3.connect(t / "bulldogbeats.db")
            try:
                _check(con)
            except sqlite3.DatabaseError as e:
                sys.exit(f"Diese Sicherung ist nicht lesbar, es wurde nichts geändert: {e}")
            finally:
                con.close()
            for suffix in ("", "-wal", "-shm"):
                old = data / f"bulldogbeats.db{suffix}"
                if old.exists():
                    old.rename(data / f"bulldogbeats.db.vorher-{stamp}{suffix}")
            shutil.move(str(t / "bulldogbeats.db"), data / "bulldogbeats.db")
            print("  Datenbank zurückgeholt (die alte heißt jetzt bulldogbeats.db.vorher-%s)" % stamp)
        if (t / "meine-aenderungen").is_dir():
            if changelog.base().exists():
                changelog.base().rename(data / f"meine-aenderungen.vorher-{stamp}")
            shutil.move(str(t / "meine-aenderungen"), changelog.base())
            print("  meine-aenderungen zurückgeholt")
    _update_dir(backup_dir() / "bilder" / "cover", changelog.base() / "cover")
    _update_dir(backup_dir() / "bilder" / "mb", data / "covers" / "mb")
    if from_cloud and not archive and rclone_ready()[0]:
        # Der Ordner in der Cloud kann jünger sein als das letzte Archiv
        remote = f"{CLOUD_REMOTE}:{CLOUD_FOLDER}"
        p = _rclone("copy", f"{remote}/meine-aenderungen", str(changelog.base()), "--update")
        if p.returncode == 0:
            print("  neueste Änderungen aus der Cloud ergänzt")
    print("Fertig. Jetzt starten: docker compose up -d")
    print("Danach in der App unter Playlists einmal „Server mit Spotify verbinden“ (Anmeldungen sind nie in der Sicherung).")
    print("Falls die Musik-SSD aus einer älteren Sicherung stammt: in der App unter Sicherung → „Änderungen erneut anwenden“.")


def _app_running() -> bool:
    import urllib.request
    try:
        with urllib.request.urlopen("http://bulldogbeats:8080/api/status", timeout=3):
            return True
    except Exception:  # noqa: BLE001
        return False


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "wiederherstellen":
        arg = sys.argv[2] if len(sys.argv) > 2 else None
        if _app_running():
            sys.exit("Die App läuft noch. Bitte zuerst anhalten: docker compose stop bulldogbeats")
        restore(arg, from_cloud=arg is None)
    elif cmd == "sichern":
        db.init()
        run()
        print(json.dumps({"backup": state["backup"], "copy": state["copy"], "cloud": state["cloud"]}, ensure_ascii=False, indent=1))
    else:
        print("Aufruf: python -m app.backup sichern | wiederherstellen [archiv.tar.gz]")
