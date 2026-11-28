#!/bin/sh
# Builds "Relay Host.app" (arm64) into build/, from a clean checkout only, stamped with its commit.
#   ./build.sh 0.2.0            build only: build/Relay Host.app, build/RelayHost.zip, build/BUILD.txt
#   ./build.sh 0.2.0 --dist     self-contained app for a new user's machine: the relay-host binary, the
#                               input dylib and the omp extensions inside, signed with the local
#                               'Apple Development' identity (ad hoc without one), copied to
#                               dist/Relay Host.app. Relay Desktop's installer ships it as
#                               Relay.app/Contents/Resources/RelayHost/Relay Host.app.
# There is no publication path: the wrapper never updates itself, and a build reaches a Mac only by
# an explicit install of the built app.
set -eu
VERSION=${1:?version}
cd "$(dirname "$0")"
# The stamp names exactly what was compiled: nothing uncommitted may go in.
if [ -n "$(git status --porcelain)" ]; then
  echo "refusing: the relay checkout has uncommitted changes (git status --porcelain)" >&2
  exit 1
fi
SHA=$(git rev-parse HEAD)
APP="build/Relay Host.app"
rm -rf "$APP" && mkdir -p "$APP/Contents/MacOS"
# The live canvas web client, embedded in relay-host as one HTML file (text import in canvas/page.ts).
# Its own isolated install (React 19.3, not hoisted over the phone's React).
(cd ../../packages/canvas-web && { [ -d node_modules ] || bun install --frozen-lockfile; } && bun run build)
(cd ../linux && bun build --compile --target=bun-darwin-arm64 --define "RELAY_BUILD_SHA=\"$SHA\"" src/main.ts --outfile "../mac-host/$APP/Contents/MacOS/relay-host")
swiftc -O -target arm64-apple-macos13 RelayHost.swift -o "$APP/Contents/MacOS/RelayHost"
# The wrapper must have no way to fetch, unpack or run a replacement of itself.
if strings "$APP/Contents/MacOS/RelayHost" | grep -E 'api\.github\.com|releases|RelayHost\.zip|/usr/bin/ditto|/bin/sh' >&2; then
  echo "refusing: the wrapper binary references an update or shell path (above)" >&2
  exit 1
fi
clang -O2 -Wall -Wextra -Werror -dynamiclib -framework ApplicationServices -mmacosx-version-min=13.0 RelayInput.c -o "$APP/Contents/MacOS/relay-input.dylib"
IDENTITY=$(security find-identity -v -p codesigning | sed -n 's/.*\([0-9A-F]\{40\}\) "Apple Development.*/\1/p' | head -n 1)
codesign --force --sign "${IDENTITY:--}" --identifier com.ike.relay.input "$APP/Contents/MacOS/relay-input.dylib"
codesign --force --sign "${IDENTITY:--}" --identifier com.ike.relay.daemon "$APP/Contents/MacOS/relay-host"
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
<key>CFBundleName</key><string>Relay Host</string>
<key>CFBundleIdentifier</key><string>com.ike.relay.host</string>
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
codesign --verify --strict "$APP"
# What an install checks before it swaps anything in: the daemon's own answer, the signer, the tree.
STAMP=$("$APP/Contents/MacOS/relay-host" --version)
if [ "$STAMP" != "$VERSION $SHA" ]; then
  echo "refusing: relay-host --version says '$STAMP', not '$VERSION $SHA'" >&2
  exit 1
fi
{
  echo "version $VERSION"
  echo "commit $SHA"
  echo "signer $(codesign -dvv "$APP" 2>&1 | sed -n 's/^Authority=//p' | head -n 1)"
  echo "team $(codesign -dvv "$APP" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
  echo "tree $(cd build && find "Relay Host.app" -type f -print0 | sort -z | xargs -0 shasum -a 256 | shasum -a 256 | cut -d' ' -f1)"
} > build/BUILD.txt
(cd build && rm -f RelayHost.zip && ditto -ck --keepParent "Relay Host.app" RelayHost.zip)
cat build/BUILD.txt
if [ "${2:-}" = "--dist" ]; then
  rm -rf dist && mkdir -p dist
  ditto "$APP" "dist/Relay Host.app"
  echo "built dist/Relay Host.app"
fi
