#!/bin/sh
# Builds build/Relay Dictation.app with SwiftPM (Voz comes from desert-ant-core). relay-desktop-deploy.ts
# copies it into Relay.app/Contents/Helpers and signs it with Relay in one --deep pass; the ad-hoc
# signature here is only for local runs. The binary needs none of SwiftPM's resource bundles
# (desert-ant-core's only one is a privacy manifest).
set -e
cd "$(dirname "$0")"
swift build -c release --product RelayDictation
APP="build/Relay Dictation.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp Resources/Info.plist "$APP/Contents/Info.plist"
cp "$(swift build -c release --show-bin-path)/RelayDictation" "$APP/Contents/MacOS/RelayDictation"
codesign --force --sign - "$APP" >/dev/null 2>&1
echo "built $APP"
