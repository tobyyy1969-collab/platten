#!/bin/bash
# Baut BulldogBeats.app neu und ersetzt die vorhandene App in /Applications (die alte bleibt als Sicherung liegen).
# Symbol und Anmeldungen bleiben, weil die Bundle-ID (de.bulldogbeats.app) gleich ist.
set -euo pipefail
cd "$(dirname "$0")"
ZIEL=/Applications/BulldogBeats.app
[ -f "$ZIEL/Contents/Info.plist" ] || { echo "Vorhandene App nicht gefunden: $ZIEL"; exit 1; }
BAU=$(mktemp -d); trap 'rm -rf "$BAU"' EXIT
APP="$BAU/BulldogBeats.app"
ditto "$ZIEL" "$APP"
P="$APP/Contents/Info.plist"
NAME=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$P")
for a in arm64 x86_64; do swiftc -O -target "$a-apple-macos13.0" main.swift -o "$BAU/$a"; done
lipo -create "$BAU/arm64" "$BAU/x86_64" -output "$APP/Contents/MacOS/$NAME"
TEXT="BulldogBeats steuert damit die Spotify-App, um deine Spotify-Titel abzuspielen."
/usr/libexec/PlistBuddy -c "Set :NSAppleEventsUsageDescription $TEXT" "$P" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :NSAppleEventsUsageDescription string $TEXT" "$P"
codesign --force --deep --sign - "$APP"
codesign --verify "$APP"
ALT="$HOME/BulldogBeats-Sicherung-$(date +%Y%m%d-%H%M%S).app"
mv "$ZIEL" "$ALT"
ditto "$APP" "$ZIEL"
echo "Fertig: $ZIEL. Die bisherige App liegt unter $ALT."
