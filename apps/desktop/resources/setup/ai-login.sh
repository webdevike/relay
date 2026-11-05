#!/usr/bin/env bash
# Sign omp in to an AI provider.
#
#   ai-login.sh <provider>                     omp's own login (`omp login <provider>`): any provider omp lists
#                                              (`omp auth-broker list`); `anthropic` is the Claude account and
#                                              `openai` the ChatGPT account (omp's `openai-codex`)
#   ai-login.sh --stdin <anthropic|openai>     reads the API key from STDIN, stores it in ~/.omp/agent/.env (chmod 600)
#
# omp login: STDIN is handed to `omp login` and must stay open until it ends. A browser sign-in listens for
# the browser's redirect (ChatGPT: http://localhost:1455/auth/callback) and reads a pasted redirect address
# or code from stdin at the same time; a key sign-in reads the pasted key from stdin and checks it with the
# provider. omp gives up, callback listener and all, the moment stdin closes. Relay keeps a pipe open and
# writes what the person pastes; closing it cancels the sign-in. omp's own lines (the page to open, what
# to paste) go out as PROGRESS lines; a pasted key or code is never echoed or logged.
#
# stdout protocol: PROGRESS lines, then `OK <provider>` or `ERR <message>`.
set -eEuo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
install_err_trap
require_macos

API_KEY_MODE=0
if [ "${1:-}" = "--stdin" ]; then API_KEY_MODE=1; shift; fi
PROVIDER="${1:-}"

case "$PROVIDER" in
  anthropic) OMP_PROVIDER=anthropic; ENV_NAME=ANTHROPIC_API_KEY; ACCOUNT=Claude ;;
  # A ChatGPT subscription signs in as omp's `openai-codex`; the plain `openai` provider is an API key.
  openai) OMP_PROVIDER=openai-codex; ENV_NAME=OPENAI_API_KEY; ACCOUNT=ChatGPT ;;
  *)
    [ "$API_KEY_MODE" = 0 ] || fail "usage: ai-login.sh --stdin <anthropic|openai>"
    printf '%s' "$PROVIDER" | grep -Eq '^[a-z0-9][a-z0-9._-]*$' || fail "usage: ai-login.sh [--stdin] <provider>"
    OMP_PROVIDER="$PROVIDER"; ENV_NAME=""; ACCOUNT="${RELAY_PROVIDER_LABEL:-$PROVIDER}"
    ;;
esac

[ -n "$(tool_path omp)" ] || fail "omp was not found; reinstall Relay"

has_account() { # has_account <omp provider id>
  local json count i p
  json="$(omp usage accounts --json </dev/null 2>/dev/null || true)"
  [ -n "$json" ] || return 1
  count="$(printf '%s' "$json" | json_get accounts)"
  case "$count" in ''|*[!0-9]*) return 1 ;; esac
  i=0
  while [ "$i" -lt "$count" ]; do
    p="$(printf '%s' "$json" | json_get "accounts.$i.provider")"
    [ "$p" = "$1" ] && return 0
    i=$((i + 1))
  done
  return 1
}

if [ "$API_KEY_MODE" = 1 ]; then
  progress 10 "Reading API key"
  key="$(cat | tr -d '\r\n' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  [ -n "$key" ] || fail "no API key was provided on stdin"
  case "$key" in *[[:space:]\"\'\\]*) fail "the API key contains characters that are not valid in a key" ;; esac
  progress 40 "Checking the key with $PROVIDER"
  # Ask the provider's model list with the key (headers via stdin config, so the key never reaches argv or the log).
  case "$PROVIDER" in
    anthropic) url=https://api.anthropic.com/v1/models
      cfg="header = \"x-api-key: $key\"
header = \"anthropic-version: 2023-06-01\"" ;;
    openai) url=https://api.openai.com/v1/models
      cfg="header = \"Authorization: Bearer $key\"" ;;
  esac
  code="$(printf '%s\n' "$cfg" | curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -K - "$url" 2>/dev/null || true)"
  case "$code" in
    200) ;;
    401|403) fail "$PROVIDER did not accept this key; check it and paste it again" ;;
    ''|000) fail "could not reach $PROVIDER to check the key; check your internet connection" ;;
    *) fail "$PROVIDER answered HTTP $code when checking the key" ;;
  esac
  env_dir="$HOME/.omp/agent"
  env_file="$env_dir/.env"
  mkdir -p "$env_dir"
  umask 077
  tmp="$(mktemp "$env_dir/.env.XXXXXX")"
  if [ -f "$env_file" ]; then grep -v "^${ENV_NAME}=" "$env_file" >"$tmp" || true; fi
  printf '%s=%s\n' "$ENV_NAME" "$key" >>"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$env_file"
  progress 100 "Saved $ENV_NAME"
  ok "$PROVIDER"
fi

# Claude and ChatGPT show in `omp usage accounts`; other providers are checked by omp itself as it logs in.
usage_checked=0
case "$OMP_PROVIDER" in anthropic|openai-codex) usage_checked=1 ;; esac

if [ "$usage_checked" = 1 ] && has_account "$OMP_PROVIDER"; then
  ok "$PROVIDER (already signed in)"
fi

# omp's own lines: to the log, and to Relay as progress (the page to open, what to paste). Empty lines stay
# in the log.
relay_lines() {
  local line
  while IFS= read -r line; do
    printf '%s\n' "$line" >>"$SETUP_LOG"
    line="$(printf '%s' "$line" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    [ -n "$line" ] && progress 20 "$line"
  done
  return 0
}

progress 10 "Signing in to $ACCOUNT"
log_line "omp login $OMP_PROVIDER"
from=$(( $(wc -c <"$SETUP_LOG" 2>/dev/null || echo 0) + 1 ))
# omp opens the browser (or names the page with the key), waits for the callback or what is pasted on
# stdin, and stores the credential in ~/.omp/agent/agent.db.
if ! omp login "$OMP_PROVIDER" 2>&1 | relay_lines; then
  # This run's `Login failed: <why>` line, without the provider's JSON body that may follow it.
  why="$(tail -c "+$from" "$SETUP_LOG" | grep -m1 'Login failed:' | sed -e 's/^.*Login failed: //' -e 's/[[:space:]]*{.*$//' || true)"
  [ -n "$why" ] || why="$(last_log_lines 2)"
  case "$why" in
    *"stdin closed"*|*"Login cancelled"*) fail "sign-in to $ACCOUNT was cancelled" ;;
    *"in use"*) fail "another sign-in is still holding the port $ACCOUNT redirects back to (quit any other Codex or omp sign-in), then try again" ;;
    *) fail "sign-in to $ACCOUNT did not finish: $why" ;;
  esac
fi
progress 90 "Checking sign-in"
if [ "$usage_checked" = 1 ]; then
  has_account "$OMP_PROVIDER" || fail "omp finished but no $PROVIDER account was saved; try again"
fi
ok "$PROVIDER"
