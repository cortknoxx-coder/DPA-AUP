#!/bin/bash
# Play every track on the connected DPA, one after another.
# Prefer local helper (npm run dev), else soft-AP 192.168.4.1
set -euo pipefail

HELPER="http://127.0.0.1:8787/device-api"
AP="http://192.168.4.1"
SECONDS_PER_TRACK="${1:-12}"

pick_base() {
  if curl -fsS -m 2 "$HELPER/api/status" >/dev/null 2>&1; then
    echo "$HELPER"
    return
  fi
  if curl -fsS -m 2 "$AP/api/status" >/dev/null 2>&1; then
    echo "$AP"
    return
  fi
  echo "No DPA found at helper :8787 or 192.168.4.1" >&2
  echo "Run this first in another terminal:" >&2
  echo "  cd /Users/corts/Documents/GitHub/DPA-AUP && npm run dev" >&2
  exit 1
}

BASE="$(pick_base)"
echo "Using $BASE"
echo "Fetching tracks…"
TRACKS_JSON="$(curl -fsS -m 8 "$BASE/api/audio/tracks")"
mapfile -t PATHS < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]);
paths=[t.get("path") or t.get("file") or "" for t in d.get("tracks") or []]
paths=[p for p in paths if p]
if not paths: raise SystemExit("No tracks on device")
print("\n".join(paths))' "$TRACKS_JSON")

echo "Found ${#PATHS[@]} tracks. Playing each for ${SECONDS_PER_TRACK}s…"
i=0
for path in "${PATHS[@]}"; do
  i=$((i+1))
  title="$(basename "$path" | sed -E 's/\.(wav|dpa)$//I; s/_/ /g')"
  echo
  echo "[$i/${#PATHS[@]}] ▶ $title"
  echo "    $path"
  enc="$(python3 -c 'import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1], safe=\"/\"))' "$path")"
  curl -fsS -m 8 "$BASE/api/audio/play?file=$enc" >/dev/null
  # Keep mid-play traffic quiet — only a light status read near the end
  sleep "$SECONDS_PER_TRACK"
  curl -fsS -m 3 "$BASE/api/status" >/dev/null || true
done

echo
echo "Done — played ${#PATHS[@]} tracks."
