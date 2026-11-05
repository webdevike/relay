#!/usr/bin/env bash
# Fetches the agent tools Relay.app ships (omp, herdr) into resources/agent-bin, through each tool's
# official installer (both download a prebuilt arm64 binary and check its sha256). electron-builder
# copies the folder to Relay.app/Contents/Resources/bin and signs the binaries with the app.
#
#   bash scripts/fetch-agent-bin.sh            # latest releases (skips a tool already fetched)
#   RELAY_OMP_REF=v18.16.0 bash scripts/fetch-agent-bin.sh
#   RELAY_AGENT_BIN_REFRESH=1 bash scripts/fetch-agent-bin.sh   # fetch again even when present
set -euo pipefail

DESKTOP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$DESKTOP/resources/agent-bin"
mkdir -p "$OUT"

[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo "fetch-agent-bin.sh builds the arm64 macOS bundle only" >&2; exit 1; }

fresh() { [ "${RELAY_AGENT_BIN_REFRESH:-}" = 1 ] || [ ! -x "$OUT/$1" ]; }

if fresh omp; then
  echo "==> Fetching omp ${RELAY_OMP_REF:-(latest)}"
  ref=""
  [ -n "${RELAY_OMP_REF:-}" ] && ref="--ref $RELAY_OMP_REF"
  # shellcheck disable=SC2086 # $ref is empty or two words
  curl -fsSL https://omp.sh/install | PI_INSTALL_DIR="$OUT" sh -s -- --binary $ref
fi
if fresh herdr; then
  echo "==> Fetching herdr (latest)"
  curl -fsSL https://herdr.dev/install.sh | HERDR_INSTALL_DIR="$OUT" sh
fi

omp_v="$("$OUT/omp" --version | sed -n '1s#^omp/##p')"
herdr_v="$("$OUT/herdr" --version | sed -n '1s/^herdr[[:space:]]*//p')"
[ -n "$omp_v" ] && [ -n "$herdr_v" ] || { echo "a fetched tool does not run" >&2; exit 1; }
printf '{"omp":"%s","herdr":"%s"}\n' "$omp_v" "$herdr_v" >"$OUT/versions.json"
echo "==> agent-bin: omp $omp_v, herdr $herdr_v"
