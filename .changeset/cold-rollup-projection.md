---
"@agentproto/runtime": patch
---

A windowed `usage_rollup` no longer re-reads a whole window of transcripts on
its first call. Two things were paying for it: the disk-only rows of the window
resolved their `index.json` sidecars one blocking read at a time (11 s of a
39 000-session window, 0.4 s over a bounded pool, now kept for the same
30-second budget as the swept mtimes), and the persisted snapshot projection
covered only the last 10 000 transcripts — a bigger file was skipped outright,
so every fresh process parsed the window again (18 GB of transcripts for 30
days). Records are now stored positionally against a per-entry field list, and
the file is filled newest-first under its existing 128 MiB budget instead of not
being written at all. Transcript reads also size their buffer to the tail they
consume rather than allocating a full chunk per session.

Measured on a 63 000-session store: a 30-day window went from 52.6 s to 3.1 s
cold and 0.9 s warm, a 90-day window from ~109 s to 17 s cold and 3.1 s warm,
with identical totals.
