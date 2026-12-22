"""Lautstärkeangleich: misst die Lautheit von Titeln ohne ReplayGain-Tags (ffmpeg, EBU R128).

Ergebnisse landen nur in der App-Datenbank (Tabelle loudness), die Dateien bleiben unverändert.
Das Messen läuft langsam und mit niedriger Priorität im Hintergrund, Titel für Titel.
"""
from __future__ import annotations

import logging
import math
import os
import re
import subprocess
import time

from . import db, scanner

log = logging.getLogger("bulldogbeats.loudness")

# ReplayGain 2.0: Bezugslautheit -18 LUFS
REFERENCE_LUFS = -18.0

state = {"running": False, "pending": 0, "done": 0, "errors": 0, "current": None}

_I = re.compile(r"I:\s*(-?[\d.]+|-inf)\s*LUFS")
_PEAK = re.compile(r"Peak:\s*(-?[\d.]+|-inf)\s*dBFS")
_DECODE_ERR = re.compile(r"error while decoding|invalid data found|corrupt|decode_frame|frame sync error|crc mismatch", re.I)


def measure(path: str, timeout: float = 600) -> tuple[float | None, float | None, str | None]:
    """Integrierte Lautheit (LUFS), höchster Ausschlag (0..1) und ggf. ein Lesefehler-Hinweis."""
    cmd = ["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-v", "info", "-i", path,
           "-map", "0:a:0", "-af", "ebur128=peak=sample", "-f", "null", "-"]
    pre = (lambda: os.nice(19)) if hasattr(os, "nice") else None
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, preexec_fn=pre, errors="replace")
    out = p.stderr
    summary = out[out.rfind("Summary:"):] if "Summary:" in out else ""
    if p.returncode != 0 or not summary:
        last = [ln for ln in out.strip().splitlines() if ln.strip()][-1:] or ["ffmpeg-Fehler"]
        raise RuntimeError(last[0][:300])
    # Datei lief durch, hatte aber Lesefehler (z. B. beschädigte Stellen): Wert gilt trotzdem, Hinweis merken
    warn = next((ln.strip()[:300] for ln in out.splitlines() if _DECODE_ERR.search(ln)), None)
    mi, mp = _I.search(summary), _PEAK.search(summary)
    lufs = float(mi.group(1)) if mi and mi.group(1) != "-inf" else None
    peak = 10 ** (float(mp.group(1)) / 20) if mp and mp.group(1) != "-inf" else None
    return lufs, peak, warn


def _pending(con, limit: int = 200):
    """Titel ohne vollständige ReplayGain-Tags, die noch nicht (oder vor einer Änderung) gemessen wurden."""
    return con.execute(
        "SELECT t.path, t.mtime FROM tracks t LEFT JOIN loudness l ON l.path=t.path "
        "WHERE (t.rg_tg IS NULL OR t.rg_ag IS NULL) AND (l.path IS NULL OR l.mtime < t.mtime) "
        "ORDER BY t.album_id, t.disc, t.track LIMIT ?", (limit,)).fetchall()


def _count_pending(con) -> int:
    return con.execute(
        "SELECT COUNT(*) FROM tracks t LEFT JOIN loudness l ON l.path=t.path "
        "WHERE (t.rg_tg IS NULL OR t.rg_ag IS NULL) AND (l.path IS NULL OR l.mtime < t.mtime)").fetchone()[0]


def loop(start_delay: float = float(os.environ.get("LOUDNESS_DELAY", "180"))) -> None:
    time.sleep(start_delay)
    con = db.connect()
    while True:
        try:
            if scanner.state["running"]:
                time.sleep(30)
                continue
            todo = _pending(con)
            state["pending"] = _count_pending(con)
            if not todo:
                state.update(running=False, current=None)
                time.sleep(600)
                continue
            state["running"] = True
            missing = 0
            for r in todo:
                if scanner.state["running"]:
                    break
                if not os.path.exists(r["path"]):
                    # Festplatte weg oder Datei gerade gelöscht: nicht als "nicht messbar" merken
                    missing += 1
                    if missing >= 3:
                        break
                    continue
                state["current"] = os.path.basename(r["path"])
                lufs = peak = err = None
                try:
                    lufs, peak, err = measure(r["path"])
                except subprocess.TimeoutExpired:
                    err = "Messung dauerte zu lange"
                except Exception as e:  # defekte Datei
                    err = str(e)[:300] or type(e).__name__
                if err:
                    state["errors"] += 1
                    err = err if lufs is None else "Lesefehler: " + err
                    log.warning("Lautheit nicht messbar: %s (%s)", r["path"], err)
                with db.writing() as w:
                    w.execute("INSERT OR REPLACE INTO loudness VALUES(?,?,?,?,?,?)",
                              (r["path"], r["mtime"], lufs, peak, err, time.time()))
                state["done"] += 1
                state["pending"] = max(0, state["pending"] - 1)
            if missing >= 3 or missing == len(todo):
                state.update(running=False, current=None)
                time.sleep(600)
        except Exception:  # pragma: no cover - nur Protokoll
            log.exception("Lautheitsmessung")
            time.sleep(300)


# ---------------------------------------------------------------- Werte für die App

def _gain(lufs: float | None) -> float | None:
    return None if lufs is None or math.isinf(lufs) or lufs < -70 else round(REFERENCE_LUFS - lufs, 2)


def gains(rows, album: bool = True) -> dict[int, dict]:
    """Je Titel: Titel- und Albumverstärkung (dB) und Spitzen. Tags gehen vor eigenen Messungen.

    Die Album-Lautheit eigener Messungen ist der energiegewichtete Mittelwert der Titel
    (je Album und Format getrennt, weil FLAC und MP3 verschieden gemastert sein können)."""
    rows = list(rows)
    if not rows:
        return {}
    con = db.connect()
    paths = [r["path"] for r in rows]
    meas = {}
    for i in range(0, len(paths), 500):
        part = paths[i:i + 500]
        for m in con.execute(f"SELECT path, lufs, peak FROM loudness WHERE path IN ({','.join('?' * len(part))})", part):
            meas[m["path"]] = (m["lufs"], m["peak"])
    groups: dict[tuple, list] = {}
    for r in rows:
        groups.setdefault((r["album_id"], r["format"]), []).append(r)
    album_calc = {}
    for key, trs in (groups.items() if album else ()):
        vals = [(meas[t["path"]][0], t["duration"] or 1) for t in trs if meas.get(t["path"], (None,))[0] is not None]
        if not vals or len(vals) < len(trs):
            continue  # noch nicht alle Titel gemessen
        energy = sum(d * 10 ** (l / 10) for l, d in vals) / sum(d for _, d in vals)
        peaks = [meas[t["path"]][1] for t in trs if meas[t["path"]][1]]
        album_calc[key] = (_gain(10 * math.log10(energy)) if energy > 0 else None, max(peaks) if peaks else None)
    out = {}
    for r in rows:
        lufs, peak = meas.get(r["path"], (None, None))
        ag, ap = album_calc.get((r["album_id"], r["format"]), (None, None))
        tg = r["rg_tg"] if r["rg_tg"] is not None else _gain(lufs)
        tp = r["rg_tp"] if r["rg_tg"] is not None else peak
        a_g = r["rg_ag"] if r["rg_ag"] is not None else ag
        a_p = r["rg_ap"] if r["rg_ag"] is not None else ap
        if tg is None and a_g is None:
            continue
        out[r["id"]] = {"tg": tg, "tp": tp, "ag": a_g, "ap": a_p,
                        "src": "tag" if r["rg_tg"] is not None else "calc"}
    return out
