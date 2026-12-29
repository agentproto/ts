---

---

Replace the React desktop window with a tray icon that drives the daemon through the `agentproto` CLI (`daemon status --json`, `start`, `restart`, `stop`, `autostart`). The tray shows running/starting/stopped/unresponsive/not-installed as distinct glyphs and menu labels, confirms before stopping or restarting when sessions are running, offers a shared "Start at login" entry, and never launches the daemon process or installs a service itself. CLI discovery goes through `~/.agentproto/cli.json`, with a single-instance guard, login autostart, and a tray-host-absent fallback on Linux; the earlier window UI (sessions, transcript, diffs, files) is removed.
