# `agentproto jury`

```text
agentproto jury run    --request <file.json> [--jury <name>] [--batch-id <id>]
                       [--batch-max-cost <usd>] [--wait] [--json]
agentproto jury run    --resume <juryId> [--wait] [--json]
agentproto jury status [<juryId>] [--json]
agentproto jury cancel <juryId> [--json]
```

CLI surface of the jury primitive (`@agentproto/jury`): a small panel of
independent jurors scores one subject against a list of criteria, blind first,
then sees the others' anonymised scores and debates for a bounded number of
rounds. The report states, per criterion, a score the remaining jurors agree on
or an explicit disagreement; it never presents an average as agreement. The
daemon side is the `jury_run` / `jury_status` / `jury_cancel` MCP tools. The
request and report shapes are in `packages/jury/CONTRACT.md`.

Each juror runs as a child session of the daemon (executor role, read-only
posture, no worktree). Which models, access profiles and ceilings a machine
uses is local configuration in `~/.agentproto/juries.json`; the repository
carries only a neutral example (`packages/jury/examples/juries.example.json`).

## `run`

Sends the request to the local daemon. `--jury` sets (or overrides) the jury
name from `juries.json`; without it the request must name a `jury` or list
`jurors` itself. `--wait` polls until the run settles and prints the outcome;
otherwise the command prints the `juryId` and returns.

`--resume` continues an `interrupted`, `cancelled` or `failed` run from its last
complete round, in fresh juror sessions. A daemon restart leaves the runs it
interrupted marked `interrupted`.

`--batch-id` groups several runs; `--batch-max-cost` is a spending ceiling in USD
(metered billing) for the whole batch. A jury is also stopped by its own
`protocol.maxCostUsd`. Both stop a jury between rounds, never inside one.

## Guards

- A Claude juror routed through OpenRouter is refused (class `policy`).
- A `private` subject is sent only to jurors whose `exposure` is in
  `protocol.allowExposure`; the others are dropped (class `policy`) before
  anything is sent.
- At most `maxConcurrentPerProfile` jurors (default 2) run at once on one
  access profile; the other turns queue.

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | started, or with `--wait` the run is `done` |
| `1` | with `--wait`, the run `failed`, was `cancelled` or `interrupted` |
| `3` | no daemon reachable, or the daemon refused the request |
| `64` | usage error |
