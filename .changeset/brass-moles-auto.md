---
"@agentproto/harness": minor
"@agentproto/runtime": patch
---

Refuse Chrome launches in sandboxed sessions instead of letting them abort.

On macOS a session whose commands run under an OS sandbox cannot start Chrome:
the launch aborts inside the sandbox and the machine shows the operator a crash
dialog. The command guard's shim directory now also holds `google-chrome`,
`google-chrome-stable`, `chrome`, `chromium`, `chromium-browser`,
`chrome-headless-shell` and `open`, and a spawn that says its sandbox cannot
start Chrome (`AGENTPROTO_CHROME_BLOCKED`, set by the harness from the
adapter's own confinement) makes each of them answer one line naming the
daemon tool to call instead — `page_render` — and exit 75. The journal records
the name alone, never the arguments, and the refusal holds in `observe` mode
too: no wait, no slot, no operator exception.

`app` (a spawn the daemon confines) refuses the Chrome app bundles and leaves
the downloaded `chrome-headless-shell` runnable; `all` (an adapter that
confines its own commands) refuses the headless shell too and points
`AGENTPROTO_CHROME_PATH`, `CHROME_PATH`, `PUPPETEER_EXECUTABLE_PATH` and
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` at the guard's refusing shim, so a
browser driver gets that message instead of a process that dies.

Every other session gets the real binary, with no journal line: a session that
can start Chrome and the browser the operator opens are untouched, and no
Chrome shim is installed off macOS. A full path typed by hand, a driver's
"installed Chrome" channel and a Chromium browser under another name are not
seen by a PATH shim; those still abort at launch inside a sandbox.
