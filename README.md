# BulldogBeats

Deine Musik in einer hellen, ruhigen App für MacBook und iPhone: FLAC-Alben und MP3s vom eigenen Server, später zusammen mit Spotify. Im Mittelpunkt stehen die Alben.

## Was BulldogBeats kann

| Bereich | Funktionen |
|---|---|
| **Einlesen** | Liest alle FLAC- und MP3-Dateien, auch in Unterordnern (CD1/CD2, Disc 2 …). Alben werden über die Tags gebildet, nicht über Ordner. Dasselbe Album als FLAC und MP3 erscheint nur einmal, mit beiden Quellen. Sampler werden erkannt. Fehlende Tags werden aus Datei- und Ordnernamen ergänzt. Nur geänderte Dateien werden neu gelesen. Ist eine Festplatte nicht eingebunden, bleibt die Bibliothek erhalten. |
| **Übersicht** | Alben (endlos scrollen), Interpreten, Jahre. Sortieren nach Interpret, Titel, Jahr, neu hinzugefügt (je Ansicht gemerkt; Sampler anfangs nach Titel, Solo-Alben nach Interpret). Filter nach Quelle. |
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

### Neuerscheinungen

Unter „Neuerscheinungen“ (Mac: Seitenleiste, iPhone: Mehr) stehen neue und angekündigte Alben der Interpreten aus der eigenen Sammlung und der Spotify-Bibliothek, aus den letzten zwölf Monaten. Wer nur auf Samplern vorkommt, zählt nicht mit. Der Server fragt dafür zweimal am Tag MusicBrainz, bis zu 40 Interpreten je Anfrage. Neuauflagen älterer Alben erscheinen nicht, weil das Datum der ersten Veröffentlichung zählt.

### Partymodus

Knopf mit den vier Ecken in der Player-Leiste, Knopf „Partymodus“ auf der Wiedergabe-Seite oder Taste P: Cover, Titel und mitlaufender Liedtext (mit Übersetzung) groß im Vollbild, dazu ein Equalizer im Hintergrund. Leertaste und Pfeile steuern wie gewohnt, F wechselt zwischen Vollbild und Fenster, Esc beendet. Die Knöpfe erscheinen bei Mausbewegung. Der Equalizer folgt bei FLAC und MP3 der echten Musik; bei Spotify ist er nachgeahmt. Auf dem iPhone füllt der Partymodus den Bildschirm.

### Hörstatistik

Unter „Hörstatistik“ (Mac: Seitenleiste, iPhone: Mehr) stehen die meistgespielten Lieder, Alben und Interpreten, lange nicht gehörte Alben und der Jahresrückblick. Ein Lied zählt nach 30 gehörten Sekunden, bei Titeln unter einer Minute nach der Hälfte. Gezählt wird, was in BulldogBeats läuft (FLAC, MP3 und Spotify), ab dem ersten Start dieser Version. Die Daten liegen nur in der App-Datenbank (`data/bulldogbeats.db`, Tabelle `plays`).

### Aufräumliste

Zeigt Alben ohne Cover, ohne Jahr, doppelte Alben, doppelte Titel im selben Album und Dateien, die sich nicht lesen lassen, jeweils mit Sprung in den Tag-Editor.

Doppelte Alben erkennt der Server an den Liedern (Titel und Länge) und am Namen, in allen eingelesenen Musikordnern. Je Fassung stehen Ordner, Format, Titelzahl und Größe da. Gelöscht wird nichts; gewollte Doppelungen lassen sich ausblenden (nur App-Datenbank).

### Verbindungen

Die Seite „Verbindungen“ (Pflege, am iPhone unter „Mehr“) zeigt, wie gut Spotify, MusicBrainz, Wikipedia, ListenBrainz und Tidal gerade antworten: Ampel, Antwortzeit, letzte Fehler, laufende Spotify-Sperren und die Zahl der Spotify-Anfragen nach Bereich und Gerät. Gezählt werden nur Dienst, Bereich, Ergebnis und Dauer, keine Suchbegriffe und keine Anmeldedaten. „Unvollständige Alben neu holen“ ergänzt fehlende Labels und Ausgaben im Hintergrund, ohne etwas zu löschen.

Eigene MusicBrainz-Kopie: Weil musicbrainz.org oft überlastet ist, holt der Server die Angaben zu Interpreten, Alben, Ausgaben, Liedern und Mitwirkenden als Paket (etwa 28 GB Download, fertig in `data/musicbrainz.db`, nicht Teil der Sicherung) und erneuert sie alle vier Wochen. Dafür müssen 70 GB frei sein. Das Einlesen läuft mit niedrigster Priorität und dauert ein paar Stunden; so lange gilt die alte Kopie. Nur was in der Kopie fehlt, wird bei musicbrainz.org gesucht.

Tests: `node tests/spotify.mjs`, `node tests/library.mjs`, `node tests/artist.mjs`, `python tests/mb.py`, `python tests/verbindungen.py`, `python tests/mblokal.py` (die Python-Tests brauchen `backend/requirements.txt` und `httpx`).

### Mitwirkende und Fassungen

Albumseite, „+“ am Lied und „Über das Lied“ zeigen, wer beteiligt war (Musik, Text, Gesang, Instrumente, Produktion, Technik). Ein Klick auf einen Namen zeigt alles in der Sammlung, woran die Person mitgewirkt hat; die Seite *Mitwirkende* listet alle. Beim Lied stehen außerdem das Original und andere Fassungen. Quellen sind MusicBrainz und die Tags der Dateien (COMPOSER, LYRICIST, PRODUCER …). Der Server schlägt die ganze Sammlung nach und nach im Hintergrund nach (höchstens eine Anfrage pro Sekunde), gespeichert wird nur in der App-Datenbank.
### Meine Änderungen und Sicherung

Alles, was du in der App änderst, steht zusätzlich als lesbare Datei in `data/meine-aenderungen/`:

```
alben/<Ordner>.json        je Albumordner: Datei, Feld, alter Wert, neuer Wert, Datum
                           (Tags aus dem Tag-Editor, Cover, Art, Kategorie, MusicBrainz-Übernahmen)
app/kategorien.json        Kategorien angelegt, umbenannt, gelöscht
app/spotify-alben.json     Art und Kategorie von Spotify-Alben
cover/                     hochgeladene Cover (und das Cover davor, für „Rückgängig“)
ausgangsstand/<Datum>.json Ist-Stand aller Tags beim ersten Start mit dem Protokoll
einstellungen.json         Sortierung, Filter, Lautstärke, Klang, Farbschema, Bühne, Liedtext-Übersetzung
```

Dateien heißen dort so, wie sie im Musikordner liegen (`flac/Interpret/Album/01.flac`), unabhängig vom Server.

Die Seite **Sicherung** (Mac: Seitenleiste, iPhone: Mehr) zeigt die letzte Sicherung, die letzte Cloud-Spiegelung
(mit Fehlermeldung), die Größe und alle Änderungen mit „Rückgängig“. Dort gibt es auch **„Änderungen erneut anwenden“**:
Wurde die Musik-SSD aus einer älteren Sicherung zurückgespielt, vergleicht BulldogBeats die Dateien mit dem Protokoll,
zeigt die Abweichungen und schreibt erst nach „Ausgewählte in die Dateien schreiben“. Mit „Auch den Ausgangsstand
einbeziehen“ kommen auch Änderungen von vor dem Protokoll zurück.

Jede Nacht um 3:30 Uhr legt BulldogBeats ein Archiv in `data/backup/` an (Datenbank über die SQLite-Backup-Funktion
plus `meine-aenderungen`). Die letzten 30 bleiben. Eigene und von MusicBrainz übernommene Cover liegen nur einmal in
`data/backup/bilder/`. Danach kommt alles ein zweites Mal auf die Musikplatte in den Ordner `BulldogBeats-Sicherung`
(nur mit `MUSIC_MODE=rw`, abschalten mit `BACKUP_KOPIE=aus`). So bleibt eine Sicherung übrig, wenn eine der beiden Platten
ausfällt. Beschädigte Datenbanken werden erkannt und verdrängen keine älteren Stände. Ist die Cloud eingerichtet, werden danach `meine-aenderungen` und
die Archive gespiegelt, nie Musik, `.env`, Passwörter oder Anmeldungen. Sind es über 1 GB, lädt BulldogBeats nichts
hoch und warnt auf der Seite Sicherung. Einstellen in der `.env`: `BACKUP_TIME`, `BACKUP_KEEP`, `CLOUD_MAX_GB`.

### Cloud-Sicherung einrichten (einmalig, rclone und Google Drive)

rclone ist im BulldogBeats-Container schon enthalten. Die Anmeldung bei Google braucht einmal einen Browser,
deshalb geht es zur Hälfte auf dem Mac.

1. **Auf dem Mac** rclone installieren (Terminal): `sudo -v ; curl https://rclone.org/install.sh | sudo bash`
   (oder mit Homebrew: `brew install rclone`).
2. **Auf plexroon** die Einrichtung starten:
   ```bash
   ssh juergen@192.168.178.20
   cd ~/bulldogbeats && git pull && docker compose up -d --build
   docker compose exec bulldogbeats rclone config
   ```
   Antworten: `n` (neue Verbindung) → Name `gdrive` → Speicher `drive` (Google Drive) →
   client_id und client_secret leer lassen (Enter) → scope `drive.file` (nur Dateien, die rclone selbst anlegt) →
   service_account_file leer → „Edit advanced config?“ `n` → „Use web browser to automatically authenticate?“ **`n`**.
3. rclone zeigt jetzt eine Zeile `rclone authorize "drive" "…"`. Diese Zeile **auf dem Mac** ins Terminal kopieren
   und ausführen. Es öffnet sich der Browser: mit dem Google-Konto anmelden und erlauben. Im Mac-Terminal erscheint
   ein langer Text zwischen `--->` und `<---End paste`.
4. Diesen Text **auf plexroon** bei `config_token>` einfügen → „Configure this as a Shared Drive?“ `n` → `y` (Keep) → `q`.
5. Prüfen: in der App unter Sicherung „Jetzt sichern“. Nach kurzer Zeit steht dort „Cloud-Spiegelung ✓“, und in
   Google Drive gibt es den Ordner **BulldogBeats-Sicherung** mit `meine-aenderungen` und `backup`.

Die Anmeldung liegt in `data/rclone/rclone.conf` auf dem Server. Sie wird nie gesichert oder hochgeladen.
Mit NordVPN auf dem Mac kann Schritt 3 scheitern: dann NordVPN kurz ausschalten.

## Umzug und Wiederherstellung

So bekommt ein neuer Server (oder plexroon nach einer neuen Festplatte) Datenbank, Änderungen und Einstellungen
aus der Cloud oder von der Musikplatte zurück. Läuft die App noch (gleicher Server, nur Daten zurückholen), genügen
`docker compose stop bulldogbeats` und die Schritte 3 und 4.

1. Docker installieren, BulldogBeats holen und einrichten wie oben unter „Installation auf dem Server“
   (`git clone`, danach `git checkout claude/project-thread-x0skli`, solange BulldogBeats auf diesem Zweig lebt;
   `.env` anlegen mit FLAC_DIR, MUSIC_MODE=rw usw.). Dann `mkdir -p data`, damit der Ordner dir gehört.
   **Noch nicht starten.**
2. Bild bauen und, falls die Cloud genutzt wird, sie wie oben einrichten, nur mit `run` statt `exec`, weil die App noch nicht läuft:
   ```bash
   docker compose build
   docker compose run --rm --no-deps bulldogbeats rclone config
   ```
3. Wiederherstellen (holt die Archive aus der Cloud und von der Musikplatte, nimmt das neueste und ergänzt die neuesten
   Änderungen aus der Cloud):
   ```bash
   docker compose run --rm --no-deps bulldogbeats python -m app.backup wiederherstellen
   ```
   Eine vorhandene Datenbank wird dabei nicht gelöscht, sondern in `bulldogbeats.db.vorher-<Zeit>` umbenannt.
   Ein bestimmtes Archiv: `… python -m app.backup wiederherstellen /data/backup/bulldogbeats-sicherung-2026-12-07_0330.tar.gz`.
4. Starten: `docker compose up -d`. Die Einstellungen (Sortierung, Lautstärke, Farbschema …) kommen mit der
   Datenbank zurück, jedes Gerät übernimmt sie beim nächsten Öffnen. Spotify und Tidal musst du auf jedem Gerät neu
   verbinden, diese Anmeldungen liegen absichtlich nur im Browser. Für die gespiegelten Playlists einmal „Server mit
   Spotify verbinden“ drücken, auch diese Anmeldung ist nie in der Sicherung.
5. Ist die Musik-SSD älter als die Sicherung: in der App unter Sicherung „Vorschau erstellen“, prüfen,
   „Ausgewählte in die Dateien schreiben“.

Ohne Cloud und ohne Musikplatte geht es auch: den Ordner `data/backup/` auf den neuen Server nach
`~/bulldogbeats/data/backup/` kopieren und Schritt 3 ausführen. Das Archiv ist ein normales `.tar.gz`; darin liegen `bulldogbeats.db` und `meine-aenderungen/`.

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
data/             Datenbank, Cover-Zwischenspeicher, meine-aenderungen/, backup/, rclone/ (entsteht beim Start)
```

Die Musikdateien werden nur geändert, wenn in der `.env` MUSIC_MODE=rw steht (Tag-Editor, Cover, „Änderungen erneut anwenden“, „Rückgängig“).

## Mac-App (macapp/)

Kleine Hülle in Swift, die BulldogBeats zeigt. Spotify-Titel spielt BulldogBeats darin selbst. Nur wenn Spotify das Abspielen länger als 30 Sekunden sperrt, übernimmt die Spotify-App auf dem Mac (AppleScript), denn das kostet keine Anfragen bei Spotify. `macapp/bauen.sh` baut die App auf dem Mac neu und ersetzt `/Applications/BulldogBeats.app`; die bisherige bleibt als Sicherung im Benutzerordner. Beim ersten Spotify-Titel fragt macOS, ob BulldogBeats Spotify steuern darf. Spotify bleibt dabei im Hintergrund, und seine Lautstärke ändert nur der Regler in BulldogBeats. Ohne Spotify-App oder Erlaubnis spielt BulldogBeats wie im Browser.
