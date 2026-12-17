"""Zugang von unterwegs über Tailscale Funnel (öffentliche https-Adresse).

Anfragen, die über Funnel aus dem Internet kommen, tragen den Kopf „Tailscale-Funnel-Request“.
Nur sie brauchen das Passwort (einmal je Gerät, danach merkt sich der Browser ein Cookie).
Im Heimnetz und über Tailscale selbst bleibt alles ohne Passwort.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import html
import secrets
import time
from urllib.parse import parse_qs

from fastapi import Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

from . import config

COOKIE = "bb_zugang"
_OPEN = ("/login", "/manifest.webmanifest", "/icons/", "/favicon")
_fails: dict[str, list[float]] = {}


def _secret() -> bytes:
    p = config.DATA_DIR / "zugang.key"
    try:
        return p.read_bytes()
    except OSError:
        config.DATA_DIR.mkdir(parents=True, exist_ok=True)
        key = secrets.token_bytes(32)
        p.write_bytes(key)
        return key


def _token() -> str:
    # Ändert sich das Passwort, werden alle alten Anmeldungen ungültig.
    return hmac.new(_secret(), b"zugang|" + config.ACCESS_PASSWORD.encode(), hashlib.sha256).hexdigest()


def _cookie_ok(cookie_header: str) -> bool:
    for part in cookie_header.split(";"):
        k, _, v = part.strip().partition("=")
        if k == COOKIE and config.ACCESS_PASSWORD and hmac.compare_digest(v, _token()):
            return True
    return False


class FunnelGate:
    """Reine ASGI-Middleware, damit Streams und Range-Anfragen unberührt durchlaufen."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = {k.decode().lower(): v.decode(errors="replace") for k, v in scope.get("headers", [])}
        path = scope.get("path", "")
        if "tailscale-funnel-request" not in headers or path.startswith(_OPEN) or _cookie_ok(headers.get("cookie", "")):
            return await self.app(scope, receive, send)
        if path.startswith("/api/"):
            res = JSONResponse({"detail": "Anmeldung nötig", "login": True}, status_code=401, headers={"X-BB-Login": "1"})
        else:
            res = RedirectResponse("/login", status_code=303)
        await res(scope, receive, send)


_PAGE = """<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>BulldogBeats</title><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<style>
:root{{color-scheme:light dark;--bg:#F6F0E8;--fg:#1E1916;--acc:#B3261E;--box:#fff;--mut:#6b625b}}
@media (prefers-color-scheme:dark){{:root{{--bg:#141A26;--fg:#EDE6DD;--acc:#E08A52;--box:#1d2535;--mut:#9aa3b5}}}}
body{{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,system-ui,sans-serif}}
form{{background:var(--box);padding:32px 28px;border-radius:18px;width:min(340px,calc(100vw - 32px));box-sizing:border-box;box-shadow:0 8px 30px rgba(0,0,0,.12);text-align:center}}
img{{width:72px;height:72px;border-radius:16px}} h1{{font-size:22px;margin:12px 0 4px}} p{{color:var(--mut);margin:0 0 18px;font-size:14px}}
input{{width:100%;box-sizing:border-box;font:inherit;padding:12px 14px;border-radius:10px;border:1px solid #9994;background:transparent;color:inherit}}
button{{margin-top:12px;width:100%;font:inherit;font-weight:600;padding:12px;border:0;border-radius:10px;background:var(--acc);color:#fff}}
.err{{color:var(--acc);font-weight:600}}
</style></head><body>
<form method="post" action="/login">
<img src="/icons/icon-192.png" alt=""><h1>BulldogBeats</h1>
<p>{msg}</p>
<input type="password" name="passwort" placeholder="Passwort" autocomplete="current-password" autofocus required>
<button type="submit">Anmelden</button>
</form></body></html>"""


def _page(msg: str, status: int = 200, err: bool = False) -> HTMLResponse:
    m = f'<span class="err">{html.escape(msg)}</span>' if err else html.escape(msg)
    return HTMLResponse(_PAGE.format(msg=m), status_code=status, headers={"Cache-Control": "no-store"})


def routes(app) -> None:
    @app.get("/login")
    def login_page():
        if not config.ACCESS_PASSWORD:
            return _page("Der Zugang von unterwegs ist noch nicht eingerichtet (ZUGANG_PASSWORT in .env fehlt).", 503, True)
        return _page("Von unterwegs einmal das Passwort eingeben. Dieses Gerät bleibt dann angemeldet.")

    @app.post("/login")
    async def login(request: Request):
        if not config.ACCESS_PASSWORD:
            return _page("Der Zugang von unterwegs ist noch nicht eingerichtet.", 503, True)
        ip = request.headers.get("x-forwarded-for", request.client.host if request.client else "?").split(",")[0].strip()
        now = time.time()
        recent = [t for t in _fails.get(ip, []) if now - t < 900]
        if len(recent) >= 10:
            return _page("Zu viele Versuche. Bitte in 15 Minuten noch einmal.", 429, True)
        body = (await request.body()).decode(errors="replace")
        pw = (parse_qs(body).get("passwort") or [""])[0]
        if not hmac.compare_digest(pw.encode(), config.ACCESS_PASSWORD.encode()):
            _fails[ip] = recent + [now]
            await asyncio.sleep(1)
            return _page("Das Passwort stimmt nicht.", 401, True)
        _fails.pop(ip, None)
        res = RedirectResponse("/", status_code=303)
        res.set_cookie(COOKIE, _token(), max_age=10 * 365 * 86400, httponly=True, secure=True, samesite="lax")
        return res
