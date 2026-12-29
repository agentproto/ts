#!/usr/bin/env bash
# Replace a published 0.2.0 app with the freshly built one, the way a drag onto
# Applications does, then start it and check which version runs. No prompt.
set -euo pipefail

bundle=$1
package=$(cd "$(dirname "$0")/.." && pwd)/package.json
want=$(node -p "require('$package').version")
work=$(mktemp -d)
apps="$work/Applications"
mount="$work/mount"
mkdir -p "$apps" "$mount" "$work/old"

version() { /usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$1/Contents/Info.plist"; }

curl -fsSL -o "$work/old.tar.gz" https://github.com/agentproto/ts/releases/download/desktop-v0.2.0/agentproto_universal.app.tar.gz
tar -xzf "$work/old.tar.gz" -C "$work/old"
ditto "$work/old/agentproto.app" "$apps/agentproto.app"
test "$(version "$apps/agentproto.app")" = 0.2.0
test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$apps/agentproto.app/Contents/Info.plist")" = sh.agentproto.desktop

dmgs=("$bundle"/dmg/*.dmg)
test "${#dmgs[@]}" -eq 1
hdiutil attach -nobrowse -noautoopen -readonly -mountpoint "$mount" "${dmgs[0]}" > /dev/null
mv "$apps/agentproto.app" "$work/replaced.app"
ditto "$mount/agentproto.app" "$apps/agentproto.app"
hdiutil detach "$mount" > /dev/null

test "$(version "$apps/agentproto.app")" = "$want"
test "$(version "$work/replaced.app")" = 0.2.0
executable=$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$apps/agentproto.app/Contents/Info.plist")

"$apps/agentproto.app/Contents/MacOS/$executable" > "$work/app.log" 2>&1 &
app=$!
trap 'kill -TERM "$app" 2> /dev/null || true' EXIT
sleep 15
kill -0 "$app" || { echo "The new app exited"; cat "$work/app.log"; exit 1; }
running=$(ps -ww -p "$app" -o command=)
case "$running" in
  "$apps/agentproto.app/Contents/MacOS/"*) ;;
  *) echo "Unexpected process: $running"; exit 1 ;;
esac
echo "Replaced 0.2.0 with $want; the running app is $running"
