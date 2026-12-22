"""Anfrage-Inhalt lesen, ohne dass die Route selbst "async" sein muss.

Routen, die in die Datenbank oder in Dateien schreiben, sind normale "def"-Routen und laufen in einem
eigenen Thread. Als "async def" würden sie den ganzen Server anhalten (auch die laufende Musik), solange
das Einlesen gerade die Schreibsperre der Datenbank hält.
"""
from __future__ import annotations

from fastapi import HTTPException, Request


async def raw_body(request: Request) -> bytes:
    return await request.body()


async def json_body(request: Request) -> dict:
    try:
        d = await request.json()
    except ValueError:
        raise HTTPException(400, "Ungültige Anfrage")
    if not isinstance(d, dict):
        raise HTTPException(400, "Ungültige Anfrage")
    return d
