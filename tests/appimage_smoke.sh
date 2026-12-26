#!/usr/bin/env bash
# Run under xvfb-run on a disposable, otherwise empty display.
set -euo pipefail
app=$(realpath "$1")
profile=$(mktemp -d)
pid=
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  rm -rf -- "$profile"
}
trap cleanup EXIT
export HOME="$profile" XDG_CONFIG_HOME="$profile/config" XDG_DATA_HOME="$profile/data"
export XDG_CACHE_HOME="$profile/cache" XDG_STATE_HOME="$profile/state"
export GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1
cd "$profile"
"$app" --appimage-extract >/dev/null
./squashfs-root/AppRun &
pid=$!
/usr/bin/python3 - <<'PY'
from pathlib import Path
import json
import time
from PIL import ImageChops, ImageGrab

# A moving cursor or clock cannot satisfy a broad scene change in two intervals.
def scene():
    return ImageGrab.grab(xdisplay=None).convert('RGB').crop((0, 60, 1280, 460))

previous = scene()
passes = 0
for _ in range(40):
    time.sleep(.5)
    frame = scene()
    diff = ImageChops.difference(frame, previous).convert('L')
    bounds = diff.getbbox()
    moving = bounds and bounds[2] - bounds[0] > 220 and sum(diff.histogram()[12:]) > 800
    passes = passes + 1 if moving else 0
    if passes >= 4:
        break
    previous = frame
else:
    raise SystemExit('No sustained highway motion detected on first launch')
for path in Path('data').rglob('fleet.json'):
    data = json.loads(path.read_text())
    assert not data['fleet'] and not any(day['rows'] for day in data['days'].values())
    assert not data['settings']['driver_rules']
print('Clean-profile AppImage motion verified')
PY
kill -0 "$pid"
