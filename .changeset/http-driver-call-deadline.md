---
"@agentproto/driver-http": minor
---

A tool call served by an HTTP driver is now bounded by a deadline the driver owns,
and a call that reaches it says so.

`runTool` arms a timer only when a ceiling is declared, and this driver declared
none: it handed the call's `signal` to `fetch` and set no clock of its own. A
server that accepted the connection and then never answered — or answered and
stalled the body — held its caller (an app screen, a workflow step, an agent)
forever. `web.search` and an `imported:` tool behind a home-grown HTTP driver both
reach that path with no `timeout_ms`.

- New `DEFAULT_HTTP_CALL_TIMEOUT_MS`, the documented default AIP-53's "Call
  timeout" asks a host to have. It sits at 30 minutes for the reason
  `@agentproto/driver-cli` gives: this driver cannot see the work behind a call
  nobody bounded, so a short default would cut a healthy call with no way for its
  author to have asked for more. It matches the CLI driver's default, so a tool
  reads the same ceiling whichever driver serves it.
- One call gets one deadline: the `deadlineMs` `runTool` computed when a ceiling
  was declared, else the driver's own `timeout_override_ms` (AIP-30), else the
  constant. At the deadline the request is aborted through its signal, and the call
  rejects with an `HttpDriverError` of code `timeout` naming the tool, the delay,
  what the request was doing when it was stopped (waiting for a server that had not
  answered, or reading the body of its `HTTP <status>` answer), and the
  `timeout_ms` declaration that lifts the ceiling. The same shape the CLI driver
  reports.
- A caller's cancel is still a cancel: the caller's signal wins the race and is
  never reported as a timeout.
