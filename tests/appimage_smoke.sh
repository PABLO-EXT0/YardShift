#!/usr/bin/env bash
# Run under xvfb-run on a disposable, otherwise empty display.
set -euo pipefail
app=$(realpath "$1")
profile=$(mktemp -d)
pid=
cleanup() {
  if [[ -z "$pid" && -f "$profile/app.pid" ]]; then pid=$(cat "$profile/app.pid" 2>/dev/null || true); fi
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  rm -rf -- "$profile"
}
trap cleanup EXIT
export HOME="$profile" XDG_CONFIG_HOME="$profile/config" XDG_DATA_HOME="$profile/data"
export XDG_CACHE_HOME="$profile/cache" XDG_STATE_HOME="$profile/state"
export GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1
cd "$profile"
"$app" --appimage-extract >/dev/null
/usr/bin/python3 - <<'PY'
from pathlib import Path
import json
import subprocess
import time
from PIL import ImageChops, ImageGrab

def scene():
    return ImageGrab.grab(xdisplay=None).convert('RGB').crop((0, 60, 1280, 460))

baseline = scene()
proc = subprocess.Popen(['./squashfs-root/AppRun'])
Path('app.pid').write_text(str(proc.pid))
ok = False
try:
    for _ in range(40):
        time.sleep(.5)
        if proc.poll() is not None:
            raise SystemExit(f'AppRun exited early with status {proc.returncode}')
        frame = scene()
        diff = ImageChops.difference(frame, baseline).convert('L')
        bounds = diff.getbbox()
        rendered = (
            bounds is not None
            and (bounds[2] - bounds[0]) > 220
            and (bounds[3] - bounds[1]) > 120
            and sum(diff.histogram()[12:]) > 800
            and len(frame.getcolors(maxcolors=256) or [0] * 257) >= 16
        )
        if rendered:
            break
    else:
        raise SystemExit('No rendered UI detected on first launch')
    for path in Path('data').rglob('fleet.json'):
        data = json.loads(path.read_text())
        assert not data['fleet'] and not any(day['rows'] for day in data['days'].values())
        assert not data['settings']['driver_rules']
    if proc.poll() is not None:
        raise SystemExit(f'AppRun exited before verification completed with status {proc.returncode}')
    print('Clean-profile AppImage launch verified')
    ok = True
finally:
    if not ok and proc.poll() is None:
        proc.terminate()
PY
pid=$(cat "$profile/app.pid")
kill -0 "$pid"
