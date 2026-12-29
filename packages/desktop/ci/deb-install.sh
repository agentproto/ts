#!/usr/bin/env bash
set -euo pipefail

debs=("$1"/deb/*.deb)
test "${#debs[@]}" -eq 1
package=$(dpkg-deb -f "${debs[0]}" Package)
entry="$HOME/.config/autostart/sh.agentproto.desktop"
daemon="$HOME/.config/systemd/user/agentproto.service"

mkdir -p "$(dirname "$daemon")"
printf '[Service]\nExecStart=/usr/bin/true\n' > "$daemon"
cp "$daemon" "$RUNNER_TEMP/desktop-daemon.service"
sudo apt-get install -y "${debs[0]}"
xvfb-run -a /usr/bin/agentproto-desktop --enable-tray-login
grep -Ex 'Exec=/usr/bin/agentproto-desktop[[:blank:]]*' "$entry"
sudo dpkg --remove "$package"
test ! -e "$entry"
test ! -e /usr/bin/agentproto-desktop
cmp "$daemon" "$RUNNER_TEMP/desktop-daemon.service"
