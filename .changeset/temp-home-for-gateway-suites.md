---
"@agentproto/runtime": patch
---

A suite that boots a daemon takes a home of its own, and refuses the machine's.

`session-follow-routes.test.ts` starts a real gateway in `beforeAll` with throwaway state — before the shared setup gives a
test its temporary `$HOME`, and without pointing the agentproto home anywhere. A daemon started there reads the real
`~/.agentproto`: the operator's configuration, stored credentials and rules. The new `helpers/temp-home.ts` gives such a
suite a temporary `$HOME` and `$AGENTPROTO_HOME` and fails it when the resolved home is not under that directory, so the
mistake shows up as a failed suite instead of a run against live state.
