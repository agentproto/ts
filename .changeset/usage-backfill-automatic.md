---
"@agentproto/runtime": minor
---

Drain the usage journal in the background instead of waiting for someone to run `usage import`.

`usage_rollup` can answer a window from the local usage journal only once a complete import has proved it holds every snapshot that existed, so an install that never ran `agentproto usage import` paid a transcript sweep on every windowed rollup — the first call after a daemon start took seconds. The daemon now runs that same import itself: ten seconds after the listener is up, one chunk of 200 sessions at a time with a pause between chunks, resuming from `.backfill-cursor` after a restart, one instance at a time behind `.backfill.lock`, and stamping the completeness marker only when a whole pass imported cleanly. Booting costs one timer — no scan, no lock, no transcript before the first tick — and the manual command stays for whoever wants it done immediately. `AGENTPROTO_USAGE_BACKFILL=off` disables it; chunk size, pause and first-tick delay are adjustable.

The rollup collector also returns its sessions in one canonical order whether or not the journal served any of them. It used to keep the registry order on the transcript-only path and session-id order otherwise, and since the reducer adds money in the order it is handed, the same store produced totals that differed in the last bits depending on whether the journal was empty.
