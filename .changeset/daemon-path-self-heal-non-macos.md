---
"@agentproto/cli": patch
---

Extend the daemon PATH self-heal beyond macOS: the login-shell probe is platform-aware (`cmd /c echo %PATH%` and `;`-separated entries on Windows, `$SHELL -lc` with a `/bin/sh` fallback on Linux), the Windows launcher gets its `set "PATH=..."` line refreshed on `daemon start`/`restart`, and the Linux pidfile fallback passes the fresh PATH in the detached serve's env.
