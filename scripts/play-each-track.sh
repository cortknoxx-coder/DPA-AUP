#!/bin/bash
# Play every track on the connected DPA, one after another.
# Works on macOS bash 3.2 (no mapfile) and Linux.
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

# Pure Python driver — avoids macOS bash 3.2 missing `mapfile`.
SECONDS_PER_TRACK="$SECONDS_PER_TRACK" BASE="$BASE" python3 - <<'PY'
import json, os, time, urllib.parse, urllib.request

base = os.environ["BASE"].rstrip("/")
seconds = float(os.environ.get("SECONDS_PER_TRACK", "12"))

def get(url, timeout=8):
    req = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read()

tracks_raw = get(f"{base}/api/audio/tracks")
data = json.loads(tracks_raw.decode("utf-8", errors="replace"))
paths = []
for t in data.get("tracks") or []:
    path = (t.get("path") or t.get("file") or "").strip()
    if path:
        paths.append((path, t.get("title") or path.rsplit("/", 1)[-1]))

if not paths:
    raise SystemExit("No tracks on device")

print(f"Found {len(paths)} tracks. Playing each for {seconds:g}s…")
for i, (path, title) in enumerate(paths, 1):
    label = title.replace("_", " ")
    print(f"\n[{i}/{len(paths)}] ▶ {label}")
    print(f"    {path}")
    enc = urllib.parse.quote(path, safe="/")
    get(f"{base}/api/audio/play?file={enc}")
    time.sleep(seconds)
    try:
        get(f"{base}/api/status", timeout=3)
    except Exception:
        pass

print(f"\nDone — played {len(paths)} tracks.")
PY
