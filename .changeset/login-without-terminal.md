---
"@agentproto/auth": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Log an account in without a terminal. `agentproto auth connect start codex` and `POST /auth/logins` make the daemon run `codex login --device-auth` and expose it as an operation: link and code, waiting, then succeeded, expired, cancelled or failed with a reason, never a token. Anything already stored is only replaced on request, and only once the new login is checked: `codex login` runs in a directory of its own, so a login that is cancelled or fails keeps the previous one. Also, each ChatGPT workspace can have its own Codex home, and a profile that pins a workspace refuses a login for another one. `agentproto auth reauth codex` picks the device code by itself over SSH and on Linux without a display (`--headless` / `--browser` to choose).
