#!/usr/bin/env bash
# Start the built AppImage on a virtual display with a session bus that hosts
# status icons, and prove the process stays alive and registers its tray icon.
set -euo pipefail

if [ -z "${APPIMAGE_CI_INNER:-}" ]; then
  exec xvfb-run -a dbus-run-session -- env APPIMAGE_CI_INNER=1 bash "$0" "$@"
fi

images=("$1"/appimage/*.AppImage)
test "${#images[@]}" -eq 1
work=$(mktemp -d)
cp "${images[0]}" "$work/agentproto.AppImage"
chmod +x "$work/agentproto.AppImage"
# Runners have no FUSE: unpack on start.
export APPIMAGE_EXTRACT_AND_RUN=1

registrations="$work/registrations.log"
: > "$registrations"
python3 -I "$(dirname "$0")/status-watcher.py" "$registrations" &
watcher=$!
# The app asks once at startup whether a status icon host exists: own the name first.
for _ in $(seq 1 30); do
  dbus-send --session --dest=org.freedesktop.DBus --print-reply /org/freedesktop/DBus \
    org.freedesktop.DBus.NameHasOwner string:org.kde.StatusNotifierWatcher 2> /dev/null | grep -q 'boolean true' && break
  sleep 1
done
dbus-send --session --dest=org.freedesktop.DBus --print-reply /org/freedesktop/DBus \
  org.freedesktop.DBus.NameHasOwner string:org.kde.StatusNotifierWatcher | grep -q 'boolean true'
setsid "$work/agentproto.AppImage" > "$work/app.log" 2>&1 &
app=$!
cleanup() {
  kill -TERM -- "-$app" 2> /dev/null || kill -TERM "$app" 2> /dev/null || true
  kill -TERM "$watcher" 2> /dev/null || true
}
trap cleanup EXIT

for _ in $(seq 1 60); do
  [ -s "$registrations" ] && break
  kill -0 "$app" 2> /dev/null || { echo "AppImage exited early"; cat "$work/app.log"; exit 1; }
  sleep 1
done
if [ ! -s "$registrations" ]; then
  echo "No tray icon was registered"; cat "$work/app.log"; exit 1
fi
echo "Tray icon registered: $(head -n 1 "$registrations")"

sleep 5
kill -0 "$app" || { echo "AppImage died after registering its icon"; cat "$work/app.log"; exit 1; }

# A second launch must hand over to the first one and exit, not add an icon.
before=$(wc -l < "$registrations")
timeout 30 "$work/agentproto.AppImage" > "$work/second.log" 2>&1 || { echo "Second launch did not exit"; cat "$work/second.log"; exit 1; }
sleep 2
test "$(wc -l < "$registrations")" -eq "$before"
kill -0 "$app"
echo "AppImage stays alive, shows one icon and a second launch exits"
