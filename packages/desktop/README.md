# agentproto-desktop

A small tray icon for agentproto. It shows whether the daemon runs, starts,
stops and restarts it, opens its interface in the browser, and has no window.
One Rust code base ([Tauri v2](https://tauri.app)) for Windows, macOS and Linux.

```
● agentproto is running · version 2.3.0     (status line, not clickable)
Open the interface
──────────
Start        (greyed while it runs)
Restart
Stop
──────────
✓ Start at login
Quit the icon (agentproto keeps running)
```

## One thing launches agentproto

The icon never runs the daemon and creates no service, task or unit. It calls
the CLI, found through `~/.agentproto/cli.json` (written by `agentproto daemon
install` and by the daemon itself; a GUI process does not share the terminal's
PATH):

| Menu | CLI call |
| --- | --- |
| state, version, interface address | `daemon status --json` (polled every 5 s, read only) |
| Start / Restart / Stop | `daemon start` / `daemon restart` / `daemon stop` |
| Start at login | `daemon autostart on\|off`, plus this icon's own login entry |

`Quit the icon` does not touch the daemon. Stop and Restart ask first, with the
number of running sessions, when there are any. A stop stays a stop: the CLI
leaves a marker that `--ensure-daemon` and the Windows supervisor respect.

## States

Each state has its own shape, not only a colour:

| State | Glyph | Meaning |
| --- | --- | --- |
| running | solid disc | `/health` answers |
| starting | ring with a dot | Start or Restart was pressed, up to 60 s |
| stopped | empty ring | installed, nothing running |
| not responding | triangle with `!` | a process exists, `/health` is silent. Never read as stopped; the icon never relaunches anything by itself |
| not installed | struck-through ring | no CLI found, or one too old for this icon. One menu entry opens the install page |

The glyphs are drawn in code (`src-tauri/src/icon.rs`) and are provisional
artwork, to be replaced by the brand mark. On macOS the icon is a template
image (follows the menu bar theme) and the app is a menu-bar agent with no Dock
icon.

## Platform limits

- **Linux**: Tauri receives no click on the icon, only the menu, and shows no
  tooltip on every desktop, so the state is also the first menu line. GNOME shows
  no tray icons without the AppIndicator extension; Ubuntu ships it. When no
  status-icon host is on the session bus, the app says so once, opens the
  interface (or the install page) and exits.
- **Windows**: the icon may sit in the hidden-icons menu until the user pins it
  in the taskbar settings. The CLI is called without a console window.
- A second launch does nothing (single instance).

## Layout

- `src-tauri/src/state.rs`: the five states, the menu rules, the confirmation text (pure).
- `src-tauri/src/cli.rs`: finds and runs the CLI, with a timeout and no console (tested against a fake CLI).
- `src-tauri/src/icon.rs`: the glyphs (pure).
- `src-tauri/src/lib.rs`: the tray, menu, dialogs, login entry.
- `ui/`: an empty page; Tauri needs a frontend directory to bundle.

## Develop

```bash
# Rust toolchain required (rustup). From this directory:
cargo test --manifest-path src-tauri/Cargo.toml   # state rules, glyphs, fake-CLI tests
pnpm tauri dev                                   # run the tray
pnpm tauri build --no-sign --ci                  # installers (CI does this on every PR)
```

CI (`.github/workflows/desktop-ci.yml`) runs the tests and builds installers on
macOS, Linux and Windows for every pull request that touches this package.

The earlier React window (sessions, transcript, diffs, files) was removed: Session
Chat, served by the daemon, does that. Its code stays in git history and the
`desktop-v0.2.0` release stays downloadable.

## Installers

Windows uses the per-user NSIS setup. Run it under the same Windows account
to upgrade an existing per-user install. For an older MSI install, use the
interactive setup and accept Tauri's prompt to remove the previous MSI.
On macOS, drag `agentproto.app` from the disk image to Applications and
choose Replace when prompted. The app keeps the name and bundle identifier
used in 0.2.0.

Linux provides a Debian package and an AppImage. Removing the Debian package
cleans up tray login entries that launch its installed executable. The Windows
uninstaller removes the current user's tray login entry. Daemon autostart
continues to be managed by the CLI.
