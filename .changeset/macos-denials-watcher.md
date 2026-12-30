---
"@agentproto/runtime": minor
---

On macOS the daemon now notices when the system's privacy protection refuses something that blocks an agent, and tells that agent. It reads the privacy daemon's log lines (read-only, no permission asked, one `log stream` child), finds the agent session from the process tree, and raises a notice only when the session also shows a "not permitted" tool result within 10 seconds. Updaters, system background jobs and services with no visible effect are only counted for a daily digest line. Set `AGENTPROTO_OS_DENIALS=off` to turn it off; other platforms are untouched.
