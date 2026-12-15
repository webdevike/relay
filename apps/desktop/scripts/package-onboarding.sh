#!/usr/bin/env bash
# Builds release/Relay-<version>-arm64.dmg with the Relay Host app and the setup scripts bundled.
# The signed app it leaves in release/mac-arm64/Relay.app is what `relay-desktop-deploy.ts public` zips for the update feed.
# Usage: bash scripts/package-onboarding.sh        (RELAY_REPO overrides the repo holding apps/mac-host)
#        RELAY_VARIANT=fresh bash scripts/package-onboarding.sh   -> release/Relay-Fresh-<version>-arm64.dmg:
#        "Relay Fresh" (ai.relay.fresh) with "Relay Fresh Host", side by side with Relay (src/main/variant.ts).
set -euo pipefail
VARIANT="${RELAY_VARIANT:-standard}"
case "$VARIANT" in standard|fresh) ;; *) echo "RELAY_VARIANT must be standard or fresh" >&2; exit 1 ;; esac

DESKTOP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELAY_REPO="${RELAY_REPO:-$(cd "$DESKTOP/../.." && pwd)}"

VERSION="$(node -p "require('$DESKTOP/package.json').version")"
[ -n "$VERSION" ] || { echo "could not read version from package.json" >&2; exit 1; }
[ -d "$RELAY_REPO/apps/mac-host" ] || { echo "RELAY_REPO has no apps/mac-host: $RELAY_REPO" >&2; exit 1; }

echo "==> Building Relay Host $VERSION (--dist) in $RELAY_REPO"
(cd "$RELAY_REPO/apps/mac-host" && RELAY_VARIANT="$VARIANT" ./build.sh "$VERSION" --dist)

if [ "$VARIANT" = fresh ]; then HOST_NAME="Relay Fresh Host"; APP_NAME="Relay Fresh"; else HOST_NAME="Relay Host"; APP_NAME="Relay"; fi
HOST_SRC="$RELAY_REPO/apps/mac-host/dist/$HOST_NAME.app"
[ -d "$HOST_SRC" ] || { echo "missing $HOST_SRC" >&2; exit 1; }

DEST="$DESKTOP/resources/RelayHost"
echo "==> Copying Relay Host.app to $DEST"
rm -rf "$DEST"
mkdir -p "$DEST"
ditto "$HOST_SRC" "$DEST/$HOST_NAME.app"

echo "==> Building desktop and packaging dmg"
cd "$DESKTOP"
pnpm exec electron-vite build
# The updater (src/main/update/packaged.ts) only runs for a build that carries its commit as a string in
# package.json (`relayBuild`); a config file keeps the CLI from parsing an all-digit sha as a number.
BUILD="$(git -C "$DESKTOP" rev-parse --short=10 HEAD)"
STAMP="$DESKTOP/.relay-stamp.builder.json"
if [ "$VARIANT" = fresh ]; then
  # Its own bundle id, name, icon and dmg; only a relay-fresh:// URL type (scripts/fresh-after-pack.cjs; relay:// stays the standard app's); `relayVariant`
  # turns on src/main/variant.ts (own config folder, host, port, home base; updater off).
  ICONSET="$DESKTOP/.relay-fresh.iconset"; ICON="$DESKTOP/.relay-fresh.icns"
  rm -rf "$ICONSET" && mkdir -p "$ICONSET"
  swift "$DESKTOP/scripts/fresh-icon.swift" "$DESKTOP/resources/icon.png" "$ICONSET/icon_512x512@2x.png"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$ICONSET/icon_512x512@2x.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
    sips -z $((s * 2)) $((s * 2)) "$ICONSET/icon_512x512@2x.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$ICON"
  printf '{"extends":"./electron-builder.yml","appId":"ai.relay.fresh","productName":"Relay Fresh","afterPack":"./scripts/fresh-after-pack.cjs","mac":{"icon":".relay-fresh.icns","artifactName":"Relay-Fresh-${version}-${arch}.${ext}"},"dmg":{"title":"Relay Fresh"},"extraMetadata":{"relayBuild":"%s","relayVariant":"fresh"}}' "$BUILD" > "$STAMP"
  trap 'rm -rf "$STAMP" "$ICONSET" "$ICON"' EXIT
else
  printf '{"extends":"./electron-builder.yml","extraMetadata":{"relayBuild":"%s"}}' "$BUILD" > "$STAMP"
  trap 'rm -f "$STAMP"' EXIT
fi
pnpm exec electron-builder --mac dmg --arm64 --publish never --config "$STAMP"
grep -aq "\"relayBuild\": \"$BUILD\"" "$DESKTOP/release/mac-arm64/$APP_NAME.app/Contents/Resources/app.asar" || { echo "app.asar does not carry relayBuild $BUILD" >&2; exit 1; }

if [ "$VARIANT" = fresh ]; then OUT="$DESKTOP/release/Relay-Fresh-$VERSION-arm64.dmg"; else OUT="$DESKTOP/release/Relay-$VERSION-arm64.dmg"; fi
[ -f "$OUT" ] || { echo "expected $OUT was not produced" >&2; exit 1; }
echo "==> Done: $OUT"
