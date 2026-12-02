---
"@agentproto/sentinel": patch
"@agentproto/runtime": patch
---

Sentinels no longer deliver the same event twice to one session. The runtime now delivers a given event id to a given target session at most once, whatever the number of matching sentinels (bounded, time-limited memory; a failed send releases the claim so the event is retried). `sentinel_watch` is idempotent per (subject, target session): a watch on a subject the session already watches through a live sentinel, such as a PR the daemon auto-watched when the session opened it, returns that sentinel with `reused: true` and merges the request into it (types unioned, the more eager urgency and `until: "never"` win, a given `batchMs` or `expiresAt` replaces the old value) instead of creating a twin. The retirement sweep no longer moves a retired child's sentinel onto its parent when the parent already has a watch on the same subject, including one that has already ended, and leaves an ended watch where it is; re-pointing a superseded session's sentinels onto a successor that already watches the subject now cancels them instead.
