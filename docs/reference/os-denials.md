# macOS privacy denials

On macOS, agents started by the daemon run without a window, so the system
refuses most protected accesses without asking anyone. The agent only sees
`EPERM` / "Operation not permitted".

The daemon watches for the refusals that really block an agent's work and
tells that agent. It never grants anything: only the owner can change a macOS
privacy setting, on the Mac itself.

## How it works

- One read-only `log stream` child, filtered by the system log to the privacy
  daemon's request lines. No permission is asked and nothing is written.
- A request is kept only when it was a real access (not a pre-flight check)
  and was refused.
- Updaters of other products, system background jobs and services with no
  visible effect are counted in one digest line a day in the daemon log.
- The program is traced to an agent session from the process tree
  (the adapter's pid, or the session marker in its environment). No session:
  digest only.
- The session must also show a new "not permitted" tool result within 10
  seconds. The log names the program, never the file, so the failing tool is
  the proof that work was blocked.
- One notice per (session, service, program) per 24 hours.
- The notice shows a fixed label for the service and a file name only (no
  directory), reduced to a safe alphabet and bounded.

## Settings

`AGENTPROTO_OS_DENIALS=off` (also `0`, `false`, `no`) turns it off. On any
other platform it does nothing.

If sessions run but the log reader has been silent for 24 hours, the daemon
log says so: the log format is Apple's and undocumented.
