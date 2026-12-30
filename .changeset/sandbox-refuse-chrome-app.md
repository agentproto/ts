---
"@agentproto/command-sandbox": patch
"@agentproto/harness": patch
"@agentproto/adapter-codex": patch
---

Keep sandboxed sessions off the macOS Chrome app. The daemon's Seatbelt profile now refuses to exec the Chrome app bundles (Google Chrome and its channels, Chrome for Testing, Chromium) with "Operation not permitted" instead of letting them abort in `_RegisterApplication` and pop a crash dialog. Adapters that confine their own commands (`ownSandbox`, set for codex) now also get the headless-shell env vars and a short instruction naming the binary to use (run outside the sandbox, since codex's own profile kills even the headless shell), and a warning is logged when no `chrome-headless-shell` is installed.
