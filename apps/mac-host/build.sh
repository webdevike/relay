#!/bin/sh
# Builds "Relay Host.app" (arm64) into build/.
#   ./build.sh 0.2.0            build only
#   ./build.sh 0.2.0 --release  also publish GitHub release host-v0.2.0, which every installed copy
#                               picks up within an hour (or via "Check for Updates")
#   ./build.sh 0.2.0 --dist     self-contained app for a new user's machine: the relay-host binary, the
#                               input dylib and the omp extensions inside, signed with the local
#                               'Apple Development' identity (ad hoc without one), copied to
#                               dist/Relay Host.app; no GitHub release. Relay Desktop's installer
#                               ships it as Relay.app/Contents/Resources/RelayHost/Relay Host.app.
set -eu
VERSION=${1:?version}
cd "$(dirname "$0")"
# RELAY_VARIANT=fresh builds "Relay Fresh Host.app" (desktop src/main/variant.ts): its own bundle id,
# signing identifiers, state folder and port, and no self-update onto the standard Relay Host.
if [ "${RELAY_VARIANT:-standard}" = fresh ]; then
  HOST_NAME="Relay Fresh Host"; BUNDLE_ID="ai.relay.fresh.host"; SIGN_PREFIX="ai.relay.fresh"
  VARIANT_KEYS="<key>RelayVariant</key><string>fresh</string><key>RelayConfigDir</key><string>.config/relay-fresh</string><key>RelaySupportDir</key><string>Library/Application Support/Relay Fresh Host</string><key>RelayPort</key><integer>7827</integer>"
else
  HOST_NAME="Relay Host"; BUNDLE_ID="com.ike.relay.host"; SIGN_PREFIX="com.ike.relay"; VARIANT_KEYS=""
fi
APP="build/$HOST_NAME.app"
rm -rf "$APP" && mkdir -p "$APP/Contents/MacOS"
# The live canvas web client, embedded in relay-host as one HTML file (text import in canvas/page.ts).
# Its own isolated install (React 19.3, not hoisted over the phone's React).
(cd ../../packages/canvas-web && { [ -d node_modules ] || bun install --frozen-lockfile; } && bun run build)
(cd ../linux && bun build --compile --target=bun-darwin-arm64 src/main.ts --outfile "../mac-host/$APP/Contents/MacOS/relay-host")
swiftc -O -target arm64-apple-macos13 RelayHost.swift -o "$APP/Contents/MacOS/RelayHost"
clang -O2 -Wall -Wextra -Werror -dynamiclib -framework ApplicationServices -mmacosx-version-min=13.0 RelayInput.c -o "$APP/Contents/MacOS/relay-input.dylib"
IDENTITY=$(security find-identity -v -p codesigning | sed -n 's/.*\([0-9A-F]\{40\}\) "Apple Development.*/\1/p' | head -n 1)
codesign --force --sign "${IDENTITY:--}" --identifier "$SIGN_PREFIX.input" "$APP/Contents/MacOS/relay-input.dylib"
codesign --force --sign "${IDENTITY:--}" --identifier "$SIGN_PREFIX.daemon" "$APP/Contents/MacOS/relay-host"
# omp extensions the host installs into ~/.omp/agent/extensions when missing (agents/extensions.ts).
mkdir -p "$APP/Contents/Resources/omp-extension"
# Bundled: the source imports ../src/agents/* by relative path, which only resolves from a repo checkout
# (Isaac's symlink). omp's own packages stay external; omp resolves them when it loads the extension.
(cd ../linux && bun build omp-extension/relay-bridge.ts --target=bun --format=esm --external '@oh-my-pi/*' \
  --outfile "../mac-host/$APP/Contents/Resources/omp-extension/relay-bridge.ts")
# herdr's own agent-state extension, when this machine has it; otherwise the host runs `herdr integration install omp`.
[ -f "$HOME/.omp/agent/extensions/herdr-omp-agent-state.ts" ] && cp "$HOME/.omp/agent/extensions/herdr-omp-agent-state.ts" "$APP/Contents/Resources/omp-extension/"
# The meetings transcription worker and its live speaker labels (meetings/asr.ts runs it with the
# venv from apps/linux/asr/setup.sh).
mkdir -p "$APP/Contents/Resources/asr"
cp ../linux/asr/relay_asr.py ../linux/asr/relay_speakers.py "$APP/Contents/Resources/asr/"
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>$HOST_NAME</string>
<key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
$VARIANT_KEYS
<key>CFBundleExecutable</key><string>RelayHost</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$VERSION</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>LSUIElement</key><true/>
</dict></plist>
EOF
# Stable signing preserves Accessibility identity across input-backend upgrades.
# No --deep: nested helpers are already signed above.
codesign --force --sign "${IDENTITY:--}" "$APP"
(cd build && rm -f RelayHost.zip && ditto -ck --keepParent "$HOST_NAME.app" RelayHost.zip)
if [ "${2:-}" = "--dist" ]; then
  codesign --verify --strict "$APP"
  rm -rf dist && mkdir -p dist
  ditto "$APP" "dist/$HOST_NAME.app"
  echo "built dist/$HOST_NAME.app"
fi
if [ "${2:-}" = "--release" ]; then
  [ "$HOST_NAME" = "Relay Host" ] || { echo "a variant host is never released to the update feed" >&2; exit 1; }
  gh release create "host-v$VERSION" build/RelayHost.zip --repo webdevike/relay --title "Relay Host $VERSION" --notes "Relay Host $VERSION" --latest
fi
