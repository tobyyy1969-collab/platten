"""Tags direkt in die Musikdateien schreiben (FLAC und MP3).

Nur Felder, die im Änderungswunsch vorkommen, werden angefasst. Ein leerer Wert
entfernt das Feld. Bilder, Liedtexte und alle übrigen Tags bleiben unverändert.
"""
from __future__ import annotations

from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3, ID3NoHeaderError, TALB, TCMP, TCON, TDOR, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK

FIELDS = ("title", "artist", "albumartist", "album", "year", "genre", "track", "disc", "compilation")

_VORBIS = {
    "title": ("title",), "artist": ("artist",), "album": ("album",), "genre": ("genre",),
    "albumartist": ("albumartist", "album artist", "album_artist"),
    "track": ("tracknumber",), "disc": ("discnumber",), "compilation": ("compilation",),
}
_ID3 = {"title": TIT2, "artist": TPE1, "albumartist": TPE2, "album": TALB, "genre": TCON,
        "track": TRCK, "disc": TPOS, "compilation": TCMP}


def _val(field: str, v) -> str | None:
    if v is None:
        return None
    if field == "compilation":
        return "1" if v in (True, 1, "1", "true") else None
    s = str(v).strip()
    return s or None


def write(path: str, fmt: str, changes: dict) -> None:
    changes = {k: _val(k, v) for k, v in changes.items() if k in FIELDS}
    if not changes:
        return
    if fmt == "FLAC":
        f = FLAC(path)
        if f.tags is None:
            f.add_tags()
        t = f.tags
        for field, v in changes.items():
            if field == "year":
                # Gelesen wird zuerst das Originaldatum: das muss mitziehen.
                keys = ["date"] + [k for k in ("originaldate", "originalyear", "year") if k in t]
            else:
                keys = list(_VORBIS[field])
            for k in keys[1:] if v else keys:
                if k in t:
                    del t[k]
            if v:
                t[keys[0]] = [v]
                for k in keys[1:]:
                    if field == "year":
                        t[k] = [v]
        f.save()
        return
    try:
        t = ID3(path)
    except ID3NoHeaderError:
        t = ID3()
    for field, v in changes.items():
        if field == "year":
            ids = ["TDRC"] + [i for i in ("TDOR", "TORY", "TYER") if i in t]
            for i in ids:
                t.delall(i)
            if v:
                t.add(TDRC(encoding=3, text=[v]))
                if "TDOR" in ids:
                    t.add(TDOR(encoding=3, text=[v]))
            continue
        cls = _ID3[field]
        t.delall(cls.__name__)
        if v:
            t.add(cls(encoding=3, text=[v]))
    t.save(path)


def set_picture(path: str, fmt: str, jpeg: bytes, width: int, height: int) -> None:
    """Vorderseiten-Cover in die Datei einbetten (ersetzt vorhandene Bilder)."""
    if fmt == "FLAC":
        f = FLAC(path)
        f.clear_pictures()
        pic = Picture()
        pic.type, pic.mime, pic.desc = 3, "image/jpeg", "Cover"
        pic.width, pic.height, pic.depth = width, height, 24
        pic.data = jpeg
        f.add_picture(pic)
        f.save()
        return
    try:
        t = ID3(path)
    except ID3NoHeaderError:
        t = ID3()
    t.delall("APIC")
    t.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=jpeg))
    t.save(path)


def clear_pictures(path: str, fmt: str) -> None:
    if fmt == "FLAC":
        f = FLAC(path)
        f.clear_pictures()
        f.save()
        return
    try:
        t = ID3(path)
    except ID3NoHeaderError:
        return
    t.delall("APIC")
    t.save(path)


def get_picture(path: str, fmt: str) -> bytes | None:
    """Eingebettetes Vorderseiten-Cover (für „Rückgängig“ beim Cover-Tausch)."""
    try:
        if fmt == "FLAC":
            pics = FLAC(path).pictures
            front = [p for p in pics if p.type == 3] or pics
            return front[0].data if front else None
        t = ID3(path)
        apic = t.getall("APIC")
        front = [p for p in apic if p.type == 3] or apic
        return front[0].data if front else None
    except Exception:  # noqa: BLE001
        return None
