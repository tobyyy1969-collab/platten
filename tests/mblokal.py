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
def cr(a, name): return [{"name": name, "joinphrase": "", "artist": {"id": a, "name": name, "sort-name": name}}]
def who(kind, n, name, attrs=()): return {"target-type": "artist", "type": kind, "attributes": list(attrs), "direction": "backward", "artist": {"id": U(n), "name": name}}
def rec(n, title, a, name, date, length, rels=(), dis=""):
    return {"id": U(n), "title": title, "length": length, "first-release-date": date, "video": False, "disambiguation": dis, "artist-credit": cr(a, name), "relations": list(rels)}
def plays(n, *attrs): return {"target-type": "work", "type": "performance", "attributes": list(attrs), "direction": "forward", "work": {"id": U(n), "title": "Lied"}}
W = [{"id": U(200), "title": "Love of My Life", "relations": [who("composer", 50, "Freddie Mercury")]},
     {"id": U(201), "title": "Deutsche Fassung", "relations": [who("lyricist", 51, "Texter"), {"target-type": "work", "type": "other version", "direction": "backward", "attributes": ["translated"], "work": {"id": U(200), "title": "Love of My Life"}}]}]
R1 = rec(100, "Love of My Life", U(1), "Queen", "1975-11-21", 217000, [who("producer", 52, "Roy Thomas Baker"), plays(200)])
R2 = rec(101, "Love of My Life", U(1), "Queen", "1979", 230000, [plays(200, "live")], "live")
R3 = rec(102, "Come Together", U(3), "The Beatles", "1969", 259000, [plays(201, "cover")])
def rl(n, g, title, date, label, *tracks):
    return {"id": U(n), "title": title, "date": date, "status": "Official", "country": "GB", "release-group": {"id": U(g)}, "cover-art-archive": {"front": True}, "label-info": [{"label": {"name": label}}],
            "relations": [who("mix", 53, "Mischer")], "media": [{"track-count": len(tracks), "tracks": [{"position": i, "title": r["title"], "length": r["length"], "artist-credit": r["artist-credit"], "recording": r} for i, r in enumerate(tracks, 1)]}]}
RL = [rl(300, 10, "A Night at the Opera", "1975-11-21", "EMI", R1), rl(301, 10, "A Night at the Opera", "2011", "Island", R1, R2), rl(302, 14, "Abbey Road", "1969", "Apple", R3)]
def pack(name, rows):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as t:
        for n, b in (("COPYING", b"x"), (f"mbdump/{name}", "".join(json.dumps(r) + "\n" for r in rows).encode())):
            i = tarfile.TarInfo(n); i.size = len(b); t.addfile(i, io.BytesIO(b))
    v = raw.getvalue()
    return lzma.compress(v[:700]) + lzma.compress(v[700:])  # mehrere Teile, wie von parallelem Packen
F = {"/LATEST": b"20261230-001001\n", "/20261230-001001/artist.tar.xz": pack("artist", A), "/20261230-001001/release-group.tar.xz": pack("release-group", G),
     **{f"/20261230-001001/{n}.tar.xz": pack(n, v) for n, v in (("work", W), ("recording", [rec(103, "Love of My Life", U(2), "Queen", "1999", 100000, [plays(200, "cover")])]), ("release", RL))}}
NAMES = ("artist", "release-group", "work", "recording", "release")
F["/20261230-001001/SHA256SUMS"] = "".join(f"{hashlib.sha256(F[f'/20261230-001001/{n}.tar.xz']).hexdigest()} *{n}.tar.xz\n" for n in NAMES).encode()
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
os.environ.update(DATA_DIR=tempfile.mkdtemp(), MB_DUMP_URL=f"http://127.0.0.1:{srv.server_port}", no_proxy="127.0.0.1", MB_KOPIE_FREI_GB="0")
from app import credits as c, db, mblokal as k, musicbrainz as mb
k.CHUNK = 50
k._shrunk = lambda lines: iter(k._shrink(list(lines)))  # ohne Helfer; mit ihnen läuft unten der eigene Prozess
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
# Ausgaben, Label, Titel, Mitwirkende, Fassungen
assert mb._releases(U(10))[1] == "EMI" and {r["id"]: r["tracks"] for r in mb._releases(U(10))[0]} == {U(300): 1, U(301): 2}
assert mb.album_now("Queen", "A Night at the Opera")["label"] == "EMI" and "pending" not in mb.album_now("Queen", "A Night at the Opera")
r = c._release(U(10), 2)
assert r["id"] == U(301) and r["people"] == [["mix", [], "Mischer", U(53)]] and [s["title"] for s in r["songs"]] == ["Love of My Life"] * 2 and r["songs"][0]["length"] == 217
assert mb.release_tracks(U(14), 1)["tracks"] == [{"disc": 1, "pos": 1, "title": "Come Together", "artist": "The Beatles", "length": 259.0}]
s = c._song("Queen", "Love Of My Life - 2011 Remaster", 217)
assert s["rec"] == U(100) and s["people"][0][2] == "Roy Thomas Baker" and s["works"][0]["people"][0][2] == "Freddie Mercury", s
assert c._song("Queen", "Love of My Life (Live)", 230)["rec"] == U(101) and c._song("Queen & Gast", "Love of My Life", 217)["rec"] == U(100)
assert c._song("The Beatles", "Come Together", 259)["works"][0]["based"] == [{"id": U(200), "title": "Love of My Life", "attrs": ["translated"]}]
v = c.work(U(200))
assert v["complete"] and v["recordings"] == 3 and v["original"]["date"] == "1975-11-21" and v["found"], v
# Unbekanntes Lied: sofort Bescheid geben, im Hintergrund im Internet suchen
real_mb, mb._mb = mb._mb, Mock(return_value={"recordings": []})
s = c._song("Mathist", "The Last Night", 200)
assert s["pending"] and "Hintergrund" in s["error"]
while mb._loading: time.sleep(.01)
assert mb._mb.called and c._song("Mathist", "The Last Night", 200) == {"found": False}
mb._mb = real_mb
# Viele Kennungen: Nummern bleiben beim Vergrößern gleich
ids = k._Ids(4)
many = [uuid.uuid5(uuid.NAMESPACE_DNS, str(i)).bytes for i in range(5000)]
assert [ids.add(m) for m in many] == [(i, True) for i in range(1, 5001)] and ids.add(many[7]) == (8, False) and ids.get(many[4999]) == 5000 and not ids.get(b"x" * 16)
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
k.full = lambda: False  # Kopie der ersten Stufe, noch ohne Ausgaben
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
k.full = lambda: k._con() is not None and k._local.full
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
k._write(folder="alt")  # sonst gilt der Stand als aktuell
assert k.start() and not k.start()
k._proc.wait(30)
print(k.state())
assert k.state()["error"] is None and k._proc.returncode == 0 and k.state()['releases'] == 3 and k.state()['recordings'] == 4 and k.full()
print("Eigene MusicBrainz-Kopie OK")
