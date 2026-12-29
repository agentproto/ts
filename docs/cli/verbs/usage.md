# `agentproto usage`

```text
agentproto usage rollup --window <w> [--profile <ref>] [--json]
agentproto usage import [--json]
```

A local-derived, provider-agnostic **spend estimate** over a rolling
window — "how much did profile X / model Y / harness Z spend in the last
5h / 7d?". Reads the daemon's `GET /usage/rollup` route, which aggregates
the durable per-session `usage_snapshot` records the daemon writes at
every turn-end and exit.

## Why this exists

`basis` is always `local-estimate`: this is what agentproto priced
locally from the snapshots (adapter-reported cost, or tokens × the in-repo
catalog), **not** the provider's actual bill. Tokens for a model with no
catalog price are surfaced separately as `unpriced` rather than folded
into a fabricated `$0` — the estimate never invents dollars for a model it
can't price.

## `rollup --window <w>`

```bash
agentproto usage rollup --window 7d
agentproto usage rollup --window 5h --profile claude-max
agentproto usage rollup --window P1DT12H --json
```

| Flag | Purpose |
|------|---------|
| `--window <w>` | **Required.** Rolling window `[now − duration, now]`. Shorthand `<int><s\|m\|h\|d\|w>` (`5h`, `7d`, `30m`, `2w`) or ISO-8601 duration (`P7D`, `PT5H`, `P1DT12H`). |
| `--profile <ref>` | Filter to a single auth profile by its `profileRef`. |
| `--json` | Emit the raw rollup JSON instead of the human-readable summary. |

Exit codes: `0` success, `1` no daemon found / request failed, `2`
missing `--window` / usage error.

### Example output

```text
7d · basis: local-estimate · sessions: 3
TOTAL  $18.4210 · 1200000 in / 400000 out tok · 5000 unpriced tok · 45.6 out/s · 52.3 text/s (87% covered) · 12.4 reas/s (90% covered)

by profile
  claude-max  $18.4210 · 1200000 in / 400000 out tok · 0 unpriced tok · 45.6 out/s · 52.3 text/s (87% covered) · 12.4 reas/s (90% covered)

by model
  claude-sonnet-4-5  $18.4210 · 1200000 in / 400000 out tok · 0 unpriced tok · 45.6 out/s · 52.3 text/s (87% covered) · 12.4 reas/s (90% covered)
  totally-unknown-zzz  $0.0000 · 0 in / 0 out tok · 5000 unpriced tok

by harness
  claude-code  $18.4210 · 1200000 in / 400000 out tok · 5000 unpriced tok · 45.6 out/s · 52.3 text/s (87% covered) · 12.4 reas/s (90% covered)

by type
  ci  $12.2800 · 800000 in / 260000 out tok · 5000 unpriced tok · 50.0 out/s · 58.0 text/s (86% covered) · 13.0 reas/s (90% covered)
  local  $6.1410 · 400000 in / 140000 out tok · 0 unpriced tok · 36.7 out/s · 41.0 text/s (88% covered) · 10.5 reas/s (89% covered)
```

When a bucket has timed sessions, `TOTAL` and every bucket line (by profile,
model, harness and type) also carry the window's throughput: generation, text
and reasoning rates, with the coverage behind the two timed ones. A rate the
window could not measure reads `n.d.` (never `0`), and a bucket with no timing
counters omits the segment entirely. The rates use the same projection as the
per-session ones `sessions show` and `sessions speed` report.

## `import`

```bash
agentproto usage import
agentproto usage import --json
```

Backfills the local usage journal from the durable `usage_snapshot` records
already present in every session transcript. Each imported record keeps the
snapshot's own `ts` and `transcriptSeq`, is written into the journal day file
of the import, and gets the stable `eventId`
(`journalId:sessionId:transcriptSeq`) the live writer would have minted, so a
second run skips everything already present and appends nothing twice. The
import never rewrites a transcript or an existing journal line, skips
forgotten sessions (`.forgotten`) and works without a running daemon. Stop the
daemon before importing: the journal has one writer, and the command refuses
with exit `1` while a daemon is found. The command exits `1` if an append or a
journal read failed.

A run that ends with no failed append, no unreadable transcript and no snapshot
it could not represent also stamps `usage/.complete-through`: from that instant
the journal is known to hold every `usage_snapshot` that existed, and
`usage_rollup` can answer a window from the journal alone instead of opening a
transcript per session. Until that marker exists the rollup keeps reading
transcripts, and it does so per session anyway for a session whose journal
records predate the current record version, or whose history starts before the
journal did. The marker is a claim about history, not a promise about the
future: sessions that run afterwards are journaled as they write, so no second
import is needed for them.

The claim is retractable, and gets retracted: a failed append (live or during an
import) deletes the marker, and so does an import pass that could not journal
everything — an unreadable transcript, a store it could not even list, a
`usage_snapshot` line it cannot represent, or an unexpected error. A torn journal
line, or a day file the reader cannot open, has the same effect on the reading
side: the journal is not served, whatever the marker says. That is deliberate —
the in-process failure counter resets on restart, so a marker left standing after
a lost line would serve a total quietly missing a snapshot, with no transcript
fallback. A deleted marker is recoverable in one command; a wrong number nobody
sees is not.

`usage import` says so and exits `1` when it could not prove the journal
complete, naming how many transcripts were unreadable and how many snapshots the
journal cannot represent. Passing `--json` prints the same counters
(`unreadable`, `diverged`) beside the rest of the result.

## What a cold rollup reads

A windowed rollup joins the sessions the window touches with their attribution,
which is one `index.json` sidecar read per session. Those reads are pooled, and
kept for the same 30-second budget the swept transcript mtimes are kept for, so
a dashboard polling inside that window reads no sidecar at all.

The snapshots themselves come from `<sessions>/.usage-snapshot-cache.json` when
they can: the incremental projection of every transcript already read, keyed by
file identity. A process that starts cold loads it and re-reads only the
transcripts appended to since — a `stat`, not a parse. The file is written under
a 128 MiB budget, filled with the most recently read transcripts first, so the
rolling window a dashboard asks for is usually already projected: 30 days of a
63 000-session store fits, a 90-day window is served from the cache down to the
budget and re-read below it. Records are stored positionally, with one field
list per transcript instead of one JSON object per record, which is what lets
the same budget hold twice as much. A file that is missing, corrupt or from an
older schema version is ignored and every transcript is read again: the
projection is a cache, never a source.

## The daemon drains it in the background

The command is the way to do it now; the daemon does it anyway, on its own,
once the import becomes unavoidable — an install that never runs the command
would otherwise pay the transcript sweep on every windowed rollup forever.

Ten seconds after the HTTP listener is up (so `/health` answers first), the
daemon starts a drain of the same import, one small chunk at a time, with a
pause between chunks: it never competes with a turn for the disk, and the boot
path itself only arms a timer — no directory scan, no lock, no transcript
before the first tick. Three files under `usage/` make it safe:

- `.backfill-cursor` holds the last session id walked, so a drain cut short by
  a restart resumes there instead of starting over; it also carries whether the
  pass has already found something it could not account for, because that
  verdict has to outlive the counters that produced it;
- `.backfill.lock` holds the owning pid, so a second daemon leaves the work
  alone (and a lock left by a dead pid is taken over);
- `.complete-through` is stamped by the last chunk of a pass that imported
  cleanly, and only then — a pass that hit an unreadable transcript, a snapshot
  it could not represent or a failed append retracts it, and it does so on the
  chunk that found the problem, not at the end of the pass: readers fall back
  again instead of trusting a journal that just proved it is missing a line.

Each chunk reads only what the journal gained since the previous one, so a pass
streams the journal once, however many chunks it takes.

No history file is ever deleted, and the drain only appends records that are
not in the journal yet, so it is safe to run next to the command or to a
previous drain.

Knobs, all optional:

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENTPROTO_USAGE_BACKFILL` | on | `off`, `0` or `false` disables the drain |
| `AGENTPROTO_USAGE_BACKFILL_CHUNK` | `200` | sessions imported per tick |
| `AGENTPROTO_USAGE_BACKFILL_PAUSE_MS` | `250` | pause between two ticks |
| `AGENTPROTO_USAGE_BACKFILL_DELAY_MS` | `10000` | wait before the first tick |

## See also

- [`sessions.md`](./sessions.md) — `sessions` surfaces per-session usage
  (`costUsd`, tokens, context) that this verb aggregates across a window
- [`serve.md`](./serve.md) — the daemon that owns the `GET /usage/rollup`
  route this verb reads
