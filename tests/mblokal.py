"""Eigene MusicBrainz-Kopie: holen (mit Abbruch und Prüfsumme), einlesen, suchen, ohne musicbrainz.org zu fragen."""
import hashlib, http.server, io, json, lzma, os, sys, tarfile, tempfile, threading, time, uuid
from pathlib import Path
from unittest.mock import Mock
root = Path(__file__).resolve().parents[1] / "backend"
sys.path.insert(0, str(root))
U = lambda n: str(uuid.UUID(int=n))
VA = "89ad4ac3-39f7-470e-963a-56509c546377"
def art(n, name, aliases=(), wiki=None, mbid=None):
    return {"id": mbid or U(n), "name": name, "sort-name": name, "type": "Group", "country": "GB", "area": {"name": "Land"}, "disambiguation": "",
            "life-span": {"begin": "1970", "end": None}, "genres": [{"name": "rock", "count": 5}], "aliases": [{"name": a} for a in aliases],
            "relations": [{"type": "wikidata", "url": {"resource": f"https://www.wikidata.org/wiki/{wiki}"}}, {"type": "discogs", "url": {"resource": "x"}}] if wiki else []}
def rg(n, title, a, name, date="1975", kind="Album", sec=()):
    return {"id": U(n), "title": title, "first-release-date": date, "primary-type": kind, "secondary-types": list(sec),
            "artist-credit": [{"name": name, "joinphrase": "", "artist": {"id": a, "name": name, "sort-name": name}}]}
A = [art(1, "Queen", ["Königin"], "Q1"), art(2, "Queen"), art(3, "The Beatles", ["Beatles"]), art(4, "Various Artists", mbid=VA)]
G = [rg(10, "A Night at the Opera", U(1), "Queen"), rg(11, "Greatest Hits", U(1), "Queen", "1981", "Album", ["Compilation"]), rg(12, "Bohemian Rhapsody", U(1), "Queen", kind="Single"),
     rg(13, "Fremd", U(2), "Queen"), rg(14, "Abbey Road", U(3), "The Beatles", "1969"), rg(15, "Bravo Hits 12", VA, "Various Artists", "1996", "Album", ["Compilation"]),
     rg(16, "Fetenhits: The Real Classics", VA, "Various Artists", "1998", "Album", ["Compilation"])]
def pack(name, rows):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as t:
        for n, b in (("COPYING", b"x"), (f"mbdump/{name}", "".join(json.dumps(r) + "\n" for r in rows).encode())):
            i = tarfile.TarInfo(n); i.size = len(b); t.addfile(i, io.BytesIO(b))
    v = raw.getvalue()
    return lzma.compress(v[:700]) + lzma.compress(v[700:])  # mehrere Teile, wie von parallelem Packen
F = {"/LATEST": b"20261230-001001\n", "/20261230-001001/artist.tar.xz": pack("artist", A), "/20261230-001001/release-group.tar.xz": pack("release-group", G)}
F["/20261230-001001/SHA256SUMS"] = "".join(f"{hashlib.sha256(F[f'/20261230-001001/{n}.tar.xz']).hexdigest()} *{n}.tar.xz\n" for n in ("artist", "release-group")).encode()
cut, ranges = [True], []
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b, start = F.get(self.path), 0
        if b is None: return self.send_error(404)
        if r := self.headers.get("Range"):
            start = int(r[6:-1]); ranges.append(start)
            if start >= len(b): return self.send_error(416)
        self.send_response(206 if start else 200); self.send_header("Content-Length", str(len(b) - start)); self.end_headers()
        part = b[start:]
        if "artist" in self.path and cut and cut.pop(): part = part[:100]  # Verbindung bricht einmal ab
        self.wfile.write(part)
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
os.environ.update(DATA_DIR=tempfile.mkdtemp(), MB_DUMP_URL=f"http://127.0.0.1:{srv.server_port}", no_proxy="127.0.0.1")
from app import db, mblokal as k, musicbrainz as mb
k.NEED_FREE, k.CHUNK = 0, 50
db.init()
assert not k.ready() and k.artists("Queen") == []
real = time.sleep
time.sleep = lambda s: real(min(s, .01))
k.load()
time.sleep = real
assert k.ready() and ranges and k.state()["artists"] == 4 and k.state()["groups"] == 7 and not k.TMP.exists()
mb._mb = Mock(side_effect=AssertionError("musicbrainz.org gefragt"))
mb._get = lambda url, *a, **kw: {"entities": {"Q1": {"sitelinks": {}}}} if "wikidata" in url else []
find = lambda a, t: mb._find_release_group(a, t)
assert find("Queen", "A Night At The Opera (Remastered)")[0]["id"] == U(10)
assert find("Beatles", "Abbey Roads") == (find("The Beatles", "Abbey Road")[0], True)
assert find("Verschiedene Interpreten", "Bravo Hits 12")[0]["id"] == U(15)
assert find("Various Artists", "Fetenhits Real Classics")[0]["id"] == U(16)
assert mb._find_local("Various Artists", "Fetenhits", True) == (None, False)  # Untertitel fehlt: nicht raten
q = mb.artist("Queen", ["A Night at the Opera"])
assert q["mbid"] == U(1) and [d["title"] for d in q["discography"]] == ["A Night at the Opera", "Greatest Hits"] and q["genres"] == ["rock"] and not q["partial"], q
assert mb._pick_artist("Queen", ["Fremd"])["id"] == U(2) and mb._pick_artist("Königin", [])["id"] == U(1)
# Nummer schon bekannt: nur noch die Ausgaben holen, keine Suche
with db.writing() as w:
    w.execute("INSERT INTO mb_cache VALUES(?,?,?)", (mb.album_key("X", "Y"), json.dumps({"found": True, "id": U(10), "title": "Y", "date": "1975", "url": "https://musicbrainz.org/release-group/1"}), time.time()))
mb._releases = lambda i: ([{"id": i}], "EMI")
y = mb.album("X", "Y", force=True)
assert y["label"] == "EMI" and y["releases"][0]["id"] == U(10) and y["date"] == "1975" and not y["partial"]
# Nicht in der Kopie: musicbrainz.org fragen
mb._mb = Mock(return_value={"release-groups": []})
assert find("Queen", "Ganz neues Album") == (None, False) and mb._mb.called
# Albumseite: sofort antworten, auch wenn musicbrainz.org hängt; Label kommt nach
gate = threading.Event()
def langsam(i): gate.wait(10); return [{"id": "r"}], "Apple"
mb._releases = langsam
s = time.time(); d = mb.album_now("The Beatles", "Abbey Road")
assert time.time() - s < 1 and d["found"] and d["pending"] and d["date"] == "1969" and mb.album_now("The Beatles", "Abbey Road")["pending"]
gate.set()
while mb._loading: time.sleep(.01)
d = mb.album_now("The Beatles", "Abbey Road")
assert d["label"] == "Apple" and "pending" not in d
d = mb.album_now("Queen", "Noch unbekannt")
assert not d["found"] and d["pending"]
while mb._loading: time.sleep(.01)
assert mb.album_now("Queen", "Noch unbekannt") == {"found": False}
# Beschädigter neuer Stand: Fehler, die alte Kopie bleibt
F["/LATEST"] = b"20270102-001001"
for n in ("artist.tar.xz", "release-group.tar.xz"): F[f"/20270102-001001/{n}"] = b"kaputt"
F["/20270102-001001/SHA256SUMS"] = F["/20261230-001001/SHA256SUMS"]
try: k.load()
except RuntimeError as e: assert "beschädigt" in str(e)
else: raise AssertionError
assert k.artists("Queen")
# Als eigener Prozess, wie in der App
F["/LATEST"] = b"20261230-001001"
assert k.start() and not k.start()
k._proc.wait(30)
print(k.state())
assert k.state()["error"] is None and k._proc.returncode == 0
print("Eigene MusicBrainz-Kopie OK")
