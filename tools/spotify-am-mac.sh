#!/bin/bash
# Einmalige Einrichtung am Mac (Jürgen 17.12.2026):
# BulldogBeats kopiert eigene Titel auf dem Server in den Spotify-Ordner. Dieser Mac holt sie
# alle 2 Minuten automatisch ab und legt sie in den Ordner "spotify" auf dem Schreibtisch,
# den die Spotify-App als Quelle für "Lokale Dateien" nutzt.
#
# Aufruf im Terminal am Mac (eine Zeile):
#   ssh juergen@192.168.178.20 'cd ~/bulldogbeats && git pull -q && cat tools/spotify-am-mac.sh' | bash

einrichten() {
  set -e
  SERVER="juergen@192.168.178.20"
  QUELLE="/mnt/musik/Spotify-Quelle"
  ZIEL="$HOME/Music/BulldogBeats-Spotify"
  SCHREIBTISCH="$HOME/Desktop/spotify"
  PLIST="$HOME/Library/LaunchAgents/de.bulldogbeats.spotify.plist"
  SSH="ssh -n -o BatchMode=yes -o ConnectTimeout=10"

  echo "1/4  Server einrichten (dauert etwa eine Minute) ..."
  $SSH "$SERVER" "set -e; mkdir -p $QUELLE; cd ~/bulldogbeats
    grep -q '^SPOTIFY_QUELLE=' .env || echo 'SPOTIFY_QUELLE=$QUELLE' >> .env
    docker compose up -d --build >/dev/null 2>&1 || docker compose up -d --build"

  echo "2/4  Ordner am Mac vorbereiten ..."
  mkdir -p "$ZIEL"
  # Hintergrund-Aufgaben dürfen nicht auf den Schreibtisch schreiben (macOS-Schutz). Deshalb liegen
  # die Dateien im Musik-Ordner, und "spotify" auf dem Schreibtisch zeigt dorthin.
  if [ -d "$SCHREIBTISCH" ] && [ ! -L "$SCHREIBTISCH" ]; then
    mv "$SCHREIBTISCH"/* "$ZIEL"/ 2>/dev/null || true
    rmdir "$SCHREIBTISCH" 2>/dev/null || true
  fi
  [ -e "$SCHREIBTISCH" ] || ln -s "$ZIEL" "$SCHREIBTISCH"

  echo "3/4  Automatisches Abholen alle 2 Minuten einrichten ..."
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>de.bulldogbeats.spotify</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/rsync</string><string>-rt</string><string>--exclude=.*</string>
    <string>-e</string><string>ssh -o BatchMode=yes -o ConnectTimeout=10</string>
    <string>$SERVER:$QUELLE/</string><string>$ZIEL/</string>
  </array>
  <key>StartInterval</key><integer>120</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/bulldogbeats-spotify.log</string>
</dict></plist>
PL
  launchctl bootout "gui/$(id -u)/de.bulldogbeats.spotify" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"

  echo "4/4  Erstes Abholen ..."
  /usr/bin/rsync -rt --exclude='.*' -e "ssh -o BatchMode=yes -o ConnectTimeout=10" "$SERVER:$QUELLE/" "$ZIEL/"
  echo
  echo "Fertig. Im Ordner 'spotify' auf dem Schreibtisch liegen jetzt: $(ls "$ZIEL" | wc -l | tr -d ' ') Titel."
  echo "Neue Titel aus BulldogBeats kommen alle 2 Minuten von selbst dazu."
}
einrichten
