# BulldogBeats

Deine Musik in einer hellen, ruhigen App für MacBook und iPhone: FLAC-Alben und MP3s vom eigenen Server, später zusammen mit Spotify. Im Mittelpunkt stehen die Alben.

## Was BulldogBeats kann

| Bereich | Funktionen |
|---|---|
| **Einlesen** | Liest alle FLAC- und MP3-Dateien, auch in Unterordnern (CD1/CD2, Disc 2 …). Alben werden über die Tags gebildet, nicht über Ordner. Dasselbe Album als FLAC und MP3 erscheint nur einmal, mit beiden Quellen. Sampler werden erkannt. Fehlende Tags werden aus Datei- und Ordnernamen ergänzt. Nur geänderte Dateien werden neu gelesen. Ist eine Festplatte nicht eingebunden, bleibt die Bibliothek erhalten. |
| **Übersicht** | Alben (endlos scrollen), Interpreten, Jahre. Sortieren nach Interpret, Titel, Jahr, neu hinzugefügt. Filter nach Quelle. |
| **Album** | Cover, Titelliste mit CDs, Quellenauswahl (FLAC oder MP3), Abspielen, Zufällig, Als Nächstes, Warteschlange. |
| **Interpret** | Alle eigenen Alben und Auftritte auf Samplern. |
| **Suche** | Interpreten, Alben und Titel; Umlaute egal („gronemeyer“ findet „Grönemeyer“). Treffer nach Quelle getrennt. |
| **Wiedergabe** | Auf dem Gerät (auch Bluetooth), Warteschlange, Zufall, Wiederholen, Sperrbildschirm-Steuerung auf dem iPhone. Mac: Leertaste = Pause, ← → = Titel, Shift + ← → = 10 Sekunden, ⌘F = Suche. |

| **Spotify** | Anmelden im Browser (links unten „Mit Spotify verbinden“, nur über die https-Adresse). Gespeicherte Spotify-Alben erscheinen in der Übersicht; dasselbe Album lokal und bei Spotify nur einmal, mit Quellenauswahl. Eigene Alben werden bei Spotify gesucht und lassen sich dort speichern. Suche zeigt erst Spotify, dann FLAC, dann MP3. Spotify-Playlists ansehen, abspielen, neu anlegen, Alben hinzufügen. Wiedergabe am Mac direkt im Browser, am iPhone über die Spotify-App (Spotify Connect, Gerät wählbar). Spotify Premium nötig. |

Kommt als Nächstes: Cover und Infos aus dem Netz, Liedtexte, Biografien, Lückenanzeige (Stufe 3), Tag-Bearbeitung und Offline-Download (Stufe 4).

## Installation auf dem Server

Voraussetzung: Docker mit Compose (`docker compose version` zeigt eine Version) und Tailscale.

```bash
git clone https://github.com/tobyyy1969-collab/platten.git bulldogbeats
cd bulldogbeats
cp .env.example .env
nano .env                 # FLAC_DIR und MP3_DIR eintragen, PUID/PGID mit "id -u" und "id -g" prüfen
docker compose up -d --build
```

Im Heimnetz läuft BulldogBeats dann unter `http://SERVER-IP:8484`. Das erste Einlesen läuft von selbst; bei 100.000 MP3s kann es eine Weile dauern. Den Fortschritt siehst du links unten.

### Sichere Adresse über Tailscale (für iPhone und Spotify nötig)

Einmalig auf dem Server:

```bash
sudo tailscale serve --bg 8484
```

Danach ist BulldogBeats überall, wo Tailscale an ist, unter `https://<servername>.<tailnet>.ts.net` erreichbar, mit gültigem Zertifikat. Voraussetzung: Im Tailscale-Admin unter DNS sind MagicDNS und „HTTPS Certificates“ eingeschaltet.

### Mit NordVPN auf dem Mac (sichere Adresse im Heimnetz)

NordVPN und Tailscale vertragen sich auf dem Mac nicht. Damit die https-Adresse zu Hause trotzdem geht, liefert ein kleiner Caddy-Dienst sie auch direkt im Heimnetz aus (Zertifikat kommt von Tailscale):

1. In `.env` auf dem Server ergänzen: `COMPOSE_PROFILES=heimnetz`, `LAN_IP=<Server-IP>`, `TS_HOST=<servername>.<tailnet>.ts.net`, dann `docker compose up -d`.
2. Auf dem Mac einmalig: `echo "<Server-IP> <servername>.<tailnet>.ts.net" | sudo tee -a /etc/hosts`
3. Firefox braucht unter Systemeinstellungen → Datenschutz & Sicherheit → Lokales Netzwerk die Erlaubnis.

Unterwegs gilt dann: NordVPN aus, Tailscale an.

### Unterwegs ohne Tailscale (Tailscale Funnel, mit Passwort)

Damit BulldogBeats überall geht, auch mit NordVPN und ohne Tailscale-App, stellt Tailscale Funnel die https-Adresse öffentlich ins Internet. Wer von außen kommt, gibt einmal je Gerät ein Passwort ein; im Heimnetz und über Tailscale bleibt es ohne.

1. In `.env` auf dem Server: `ZUGANG_PASSWORT=<langes Passwort>`, dann `docker compose up -d`.
2. Auf dem Server: `sudo tailscale funnel --bg 8484` (ersetzt `tailscale serve`; beim ersten Mal zeigt der Befehl einen Link, über den Funnel im Tailscale-Konto freigeschaltet wird).
3. Prüfen: `tailscale funnel status` zeigt „Funnel on“. Die Adresse ist nach einigen Minuten aus dem Internet erreichbar.
4. Auf dem Mac den Eintrag in `/etc/hosts` entfernen, sonst zeigt die Adresse unterwegs ins Heimnetz.

Zurück auf nur privat: `sudo tailscale funnel --https=443 off` und danach wieder `sudo tailscale serve --bg 8484`.

### Klang

Unter „Klang“ (Mac: Seitenleiste, iPhone: Mehr) gibt es Lautstärkeangleich (ReplayGain aus den Tags; Titel ohne Angaben misst der Server selbst mit ffmpeg, Ergebnisse nur in der App-Datenbank) und Überblenden (2 bis 12 Sekunden, wahlweise nicht innerhalb eines Albums). Beides wirkt auf FLAC und MP3 am Mac. Auf dem iPhone lässt Safari das nicht zu, und Spotify-Titel spielt Spotify selbst ab.

### Hörstatistik

Unter „Hörstatistik“ (Mac: Seitenleiste, iPhone: Mehr) stehen die meistgespielten Lieder, Alben und Interpreten, lange nicht gehörte Alben und der Jahresrückblick. Ein Lied zählt nach 30 gehörten Sekunden, bei Titeln unter einer Minute nach der Hälfte. Gezählt wird, was in BulldogBeats läuft (FLAC, MP3 und Spotify), ab dem ersten Start dieser Version. Die Daten liegen nur in der App-Datenbank (`data/bulldogbeats.db`, Tabelle `plays`).

### Aufräumliste

Zeigt Alben ohne Cover, ohne Jahr, mögliche Duplikate (gleiches Album unter anderem Namen, Titel doppelt im Album) und Dateien, die sich nicht lesen lassen, jeweils mit Sprung in den Tag-Editor.

### Mitwirkende und Fassungen

Albumseite, „+“ am Lied und „Über das Lied“ zeigen, wer beteiligt war (Musik, Text, Gesang, Instrumente, Produktion, Technik). Ein Klick auf einen Namen zeigt alles in der Sammlung, woran die Person mitgewirkt hat; die Seite *Mitwirkende* listet alle. Beim Lied stehen außerdem das Original und andere Fassungen. Quellen sind MusicBrainz und die Tags der Dateien (COMPOSER, LYRICIST, PRODUCER …). Der Server schlägt die ganze Sammlung nach und nach im Hintergrund nach (höchstens eine Anfrage pro Sekunde), gespeichert wird nur in der App-Datenbank.

### Auf dem iPhone als App

Die https-Adresse in Safari öffnen, Teilen-Knopf, „Zum Home-Bildschirm“.

### Aktualisieren

```bash
git pull && docker compose up -d --build
```

## Eigene Titel in der Spotify-App (Spotify-Ordner)

BulldogBeats legt eigene Titel auf Wunsch als **Kopie** (nie verschoben) in einen Ordner, den die
Spotify-App am Mac als Quelle für „Lokale Dateien“ nutzt. So kommen sie in Spotify-Playlists und mit
der heruntergeladenen Playlist aufs iPhone.

1. Auf dem Server: `mkdir -p /mnt/musik/Spotify-Quelle`, in `.env` `SPOTIFY_QUELLE=/mnt/musik/Spotify-Quelle`.
2. Freigabe für den Mac (falls der Ordner nicht schon anders erreichbar ist): `SAMBA_PASSWORT=…` in `.env`
   und `spotifyquelle` zu `COMPOSE_PROFILES` hinzufügen (z. B. `COMPOSE_PROFILES=heimnetz,spotifyquelle`).
3. `docker compose up -d --build`.
4. Mac: Finder → Gehe zu → Mit Server verbinden → `smb://192.168.178.20/Spotify-Quelle`.
   Spotify → Einstellungen → Lokale Dateien anzeigen → Quelle hinzufügen → diesen Ordner.
5. In BulldogBeats: „+“ am Titel → „Für die Spotify-App bereitstellen“ (passiert auch automatisch beim
   Hinzufügen eines eigenen Titels zu einer Playlist). Seite „Spotify-Ordner“ zeigt alles, Format FLAC oder MP3.

## Playlists ordnen und spiegeln

- **Ordner, Reihenfolge, Favoriten:** Auf der Seite *Playlists* Ordner anlegen (auch Unterordner), Playlists hineinziehen oder über „⋯“ verschieben, ★ heftet eine Playlist oben an. In der Seitenleiste lässt sich „Alle Playlists“ samt Ordnern auf- und zuklappen. Das alles gilt nur in BulldogBeats: Spotify gibt Ordner und Reihenfolge über seine Schnittstelle nicht heraus.
- **Viele Playlists:** Suchfeld, Kachel- oder Listenansicht, Sortierung (eigene, A–Z, Z–A, wie in Spotify, Titelzahl, Ersteller), „Auswählen“ für mehrere Playlists auf einmal (verschieben, anheften, löschen; Umschalt-Klick wählt einen Bereich), Ordner als eigene Seite (Klick auf den Ordner in der Seitenleiste), „Ordnen …“ zum Auf-/Zuklappen aller Ordner und alphabetischen Ordnen, Ordner-Regeln (Namensteile, z. B. „80er“, sortieren neue Playlists automatisch ein).
- **Löschen:** „⋯ → Löschen“ entfernt die Playlist auch in Spotify (wie in der Spotify-App). Unter *Zuletzt gelöscht* lässt sie sich 90 Tage lang zurückholen.
- **Spiegel:** „↻ Playlist spiegeln“ legt eine eigene, private Spotify-Playlist an, die der Server jeden Morgen ab 6 Uhr auffrischt (Ersetzen, Sammeln oder einmal kopieren). Quellen: die Spotify-Charts eines Landes (Top 10–200, täglich oder wöchentlich, gelesen von der Fan-Seite kworb.net, weil Spotify seine eigenen Chart-Playlists für fremde Apps sperrt) oder der Link zur Playlist eines anderen Nutzers. Dafür verbindet man den Server einmal mit Spotify (Knopf im Spiegel-Fenster); die Anmeldung liegt in `data/bulldogbeats.db`.

## Aufbau

```
backend/app/      Python (FastAPI): Einlesen, Datenbank (SQLite), Cover, Streaming
web/              die App (HTML, CSS, JavaScript, ohne Build-Schritt)
data/             Datenbank und Cover-Zwischenspeicher (entsteht beim Start)
```

Die Musikdateien werden in Stufe 1 nur gelesen, nie verändert.
