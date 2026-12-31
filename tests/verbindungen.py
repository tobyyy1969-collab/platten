"""Verbindungen: Zählen, Sperren, Meldungen von Geräten und Prüfung der Eingaben."""
import os, sys, tempfile, time
from pathlib import Path
os.environ.update(DATA_DIR=tempfile.mkdtemp(), MUSIC_DIRS="/tmp", BB_NO_AUTOSCAN="1", BB_NO_PREFETCH="1", BB_NO_MIRRORS="1",
                  BB_NO_LOUDNESS="1", BB_NO_BACKUP="1")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from fastapi.testclient import TestClient
from app import verbindungen as v
from app.main import app

with TestClient(app) as c:
    get = lambda: {s["id"]: s for s in c.get("/api/verbindungen").json()["services"]}
    assert all(s["light"] == "grau" for s in get().values())
    ev = [{"service": "spotify", "area": "artists", "status": 200, "ms": 120, "ago": 1000}] * 9
    ev += [{"service": "spotify", "area": "artists", "status": 429, "ms": 90, "hold": "artists", "wait": 540, "ago": 0}]
    bad = [{"service": "musicbrainz", "status": 200}, {"service": "spotify", "area": "geheim?q=x", "status": 200}, 7, None,
           {"service": "tidal", "status": "x"}, {"service": "tidal", "wait": 1e999}, {"service": "tidal", "hold": ["a"]}]
    assert c.post("/api/verbindungen/melden", json={"device": "iPhone", "events": ev}).json()["count"] == 10
    import json
    assert c.post("/api/verbindungen/melden", content=json.dumps({"events": bad})).json()["count"] in (0, 1)
    s = get()["spotify"]
    assert s["light"] == "rot" and s["locks"][0]["area"] == "artists" and 530 < s["locks"][0]["left"] <= 540
    assert (s["today"], s["s30"], s["ok"]) == (10, 10, 90) and s["devices"] == [["iPhone", 10]]
    assert s["last_error"]["status"] == 429 and len(s["blocked"]) == 1
    v.record("spotify", 200, 100, "artists", at=time.time() + 10)  # wieder frei: Sperre zu Ende
    assert not get()["spotify"]["locks"]
    for i in range(10):
        v.record_url("https://musicbrainz.org/ws/2/artist", 503 if i < 3 else 200, 200)
        v.record_url("https://de.wikipedia.org/w/api.php", 0, 8000)
    s = get()
    assert s["musicbrainz"]["light"] == "gelb" and s["wikipedia"]["light"] == "rot" and s["listenbrainz"]["light"] == "grau"
    assert c.post("/api/verbindungen/alben").json()["started"]
print("Verbindungen OK")
