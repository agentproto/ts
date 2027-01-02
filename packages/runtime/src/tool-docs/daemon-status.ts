import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `daemon-health-tools.ts` (daemon_health), `session-tools.ts`
 * (host_load, usage_rollup), `host/load.ts` (report shape),
 * `orchestration-tools.ts` and `activity-projection.ts` (activities_list),
 * `accounts/usage-rollup.ts` (rollup shape), `docs/cli/verbs/{host,usage,doctor}.md`.
 */
export const daemonStatusToolDoc = defineToolFamilyDoc({
  family: "daemon-status",
  title: "Daemon and host status",
  summary:
    "Check that the daemon is alive and how it is configured, why the host is slow, what the daemon is busy or waiting on, and what the sessions cost.",
  whenToUse: [
    "Confirm the daemon still answers and read its boot settings, version and warnings.",
    "Find out why the machine is slow and which session owns the heavy processes.",
    "See what is active or blocked right now (turns, gates, workflow steps, PRs, cron runs).",
    "Estimate spend over a window by profile, model or harness.",
  ],
  workflow: [
    "Call `daemon_health` first: a failed call, not a field, is how an unreachable daemon shows up.",
    "Call `host_load` when the host is slow; read `warnings` and the `session` tag of each top process.",
    "Call `activities_list` to see what is `active` or `pending` and what each pending item is `waitingOn`.",
    "Call `usage_rollup` with a `window` for a local cost estimate; add `githubEgress: true` to see which daemon callers spent GitHub API calls and what share was not the daemon's.",
  ],
  cliCommands: [
    {
      verb: "host",
      command: "agentproto host load --full",
      note: "Same report as `host_load`; `--fresh` and `--budget <ms>` map to `fresh` and `budgetMs`. `host health` and `host stop-process` have no MCP tool.",
    },
    {
      verb: "usage",
      command: "agentproto usage rollup --window 7d --profile team-primary",
      note: "Same as `usage_rollup` (`--profile` is `profileRef`); `--json` prints the raw rollup. The CLI has no `groupBy`, `probe` or `githubEgress` flag.",
    },
    {
      verb: "doctor",
      command: "agentproto doctor --only daemon",
      note: "Read-only install check that includes the daemon's `/health`. No MCP tool.",
    },
  ],
  seeAlso: ["quota", "account-health", "session-lifecycle", "ap-models-auth"],
  tools: {
    daemon_health: {
      effect: "read",
      examples: [
        {
          label: "Probe the daemon",
          args: {},
          outcome:
            "Returns `alive`, `status`, `instanceId`, `workspace`, `uptimeMs`, `version`, `build`, the effective boot knobs (`resumeSessionsOnBoot`, `idleReapAfterMs`, `crashDetectIntervalMs`, `turnStallAfterMs`, ...), and `warnings`.",
        },
      ],
      returns:
        "Besides the settings: `modelCooldowns`, `accountHealth` (closed accounts and when they return), `cron.pausedJobs`, `appRegistryIssues` and `appRegistryRepairs`, `appFramed` (what `apps.framed` really does: `framed`, `notFramed` for a listed id with no installed screen, `isolated` for one that keeps its own origin), `appIsolation` (the apps served on an origin of their own, and `setting` `invalid` with its reason when `apps.isolated` could not be read: every app page and tool route then answers 503; the setting covers the HTTP routes under `/apps/`, the MCP tools that take an app id and the A2A task route: such an app is reached from its own address, or by a proven operator or a proven session; the refusal is `app_isolated`), `ingress` (push-feed delivery supervision: state per feed, failure rates, recent ingress alerts; a feed on a machine with no public address is shown `poll-only` and never alerts, a lost address degrades it at once, and the history missed during an outage is caught up when the address returns, with an `ingress.gap` alert for any stretch the source could not give back), and `sandboxSessions` when available.",
      pitfalls: [
        "`status` is `ok`, or `degraded` when the daemon's registry entry could not be written: `daemonRegistry` then gives the error `code`, and clients that look the daemon up by its registry entry will not find it.",
        "`alive` is always true on a successful return: an unreachable daemon shows up as a failed or timed-out call, never as `alive: false`.",
        "It is the in-process twin of `GET /health`, with no side effect; both report the same persisted `instanceId`.",
        "Numeric knobs read 0 when the matching feature is off.",
        "`appPageCalls: true` adds which apps' pages call which app so far (`rows` of two app ids, a count and first and last dates, plus `totals` by case: `same`, `other`, `unknown`, `non-browser`). It is read only when asked for, and refused (`refused`) to an app call that carries no session token (a reserve on these numbers, not an access control: a call with no app token is the operator's). Only the refusal between apps is counted among refusals; calls refused for want of an operator's or a device's proof are not, on purpose. `corruptFile` shows when the counts file could not be read as one and has not been put aside yet. `setAside` appears when an unreadable counts file was kept aside; `unreadable` when the file cannot be read now.",
      ],
    },
    host_load: {
      effect: "read",
      examples: [
        {
          label: "Quick report",
          args: {},
          outcome:
            "Returns load average against core count, CPU, memory, swap, disks, the top 10 processes by CPU and by memory (each tagged with its owner), and `warnings`.",
        },
        {
          label: "Full detail on a saturated host",
          args: { detail: "full", fresh: true, budgetMs: 5000 },
          outcome: "Adds a per-session rollup and every process, bypasses the cache and gives the memory probe 5 seconds.",
        },
      ],
      returns:
        "`loadPerCore`, `cpu`, `memory`, `swap`, `disks`, `topByCpu`, `topByMemory`, `warnings`, and `partial` naming probes that failed or timed out; `sessions` and `processes` with `detail: \"full\"`.",
      pitfalls: [
        "It is bounded to about 2 seconds: a slow probe is named in `partial` and the rest still ships. `budgetMs` accepts 300 to 60000 (default 1900).",
        "The answer is cached for about 2 seconds; `fresh: true` resamples.",
        "A caller limited to a subtree of sessions sees the host metrics but only its own sessions' processes, marked `scoped`.",
        "Read-only: nothing is stopped and no sudo is needed.",
      ],
    },
    activities_list: {
      effect: "read",
      examples: [
        {
          label: "What is running or blocked now",
          args: {},
          outcome: "Returns `{ activities, counts }` with non-terminal records only; `counts` holds the `active` and `pending` numbers.",
        },
        {
          label: "What one session is waiting on",
          args: { sessionId: "<session-id>", state: "pending" },
          outcome: "Returns that session's pending records, each with `waitingOn` naming the blocker.",
        },
        {
          label: "Recent finished PR activity, paged",
          args: { kind: "pr", includeTerminal: true, limit: 20 },
          outcome: "Returns `{ items, nextCursor?, total }` including done, failed and cancelled records.",
        },
      ],
      returns: "Each record: `id`, `kind`, `sessionId`, `source`, `title`, `state`, `waitingOn`, `startedAt`, `endedAt`, `staleSince`, `taskId`, `turn` (`turn` records only: `{ number, phase, sessionName }`, the structured pieces of `title`).",
      pitfalls: [
        "States are `active`, `pending`, `done`, `failed`, `cancelled`; kinds are `turn`, `policy`, `gate`, `commit`, `workflow-step`, `pr`, `cron-run`; sources are `supervisor`, `workflow`, `session`, `code-host`, `cron`.",
        "Passing a terminal `state` implies `includeTerminal`.",
        "Records are compact by default and the `error` detail only comes with `full: true`; `limit` is capped at 200.",
        "For live changes subscribe to the `activity:changed` event with `session_events_poll` instead of polling this list.",
      ],
    },
    usage_rollup: {
      effect: "read",
      examples: [
        {
          label: "Spend over the last 7 days",
          args: { window: "7d" },
          outcome: "Returns `total`, `byProfile`, `byModel`, `byHarness`, `byType`, `sessionsConsidered` and `basis: \"local-estimate\"`.",
        },
        {
          label: "One profile, by model only",
          args: { window: "5h", profileRef: "team-primary", groupBy: ["model"] },
          outcome: "Returns `total` and `byModel` for that profile over the last 5 hours.",
        },
        {
          label: "Spend by execution place",
          args: { window: "7d", groupBy: ["type"] },
          outcome: "Returns `total` and `byType` with `local`, `sandbox` and `ci` buckets.",
        },
        {
          label: "Spend per calendar day",
          args: { window: "7d", groupBy: ["day"] },
          outcome: "Returns `total` and `byDay`: `[{ day: \"2026-12-20\", spentUsd, tokensIn, tokensOut, unpricedTokens }, …]`, ascending, only days that have usage.",
        },
        {
          label: "Who spends GitHub API calls",
          args: { window: "1h", githubEgress: true },
          outcome: "Adds `githubEgress`: `total`, `byBucket`, `top` callers per bucket and, per bucket, the `unattributed` share the daemon did not make; `sessionJournal` adds, per session id, the calls the sessions' own `gh` made when the opt-in counting shim (`AGENTPROTO_GH_COUNT=1` on the daemon) is on.",
        },
      ],
      returns: "Buckets with cost, token counts and `unpricedTokens`; cache and reasoning token counts only when some session reports them. Each bucket also carries `speed` — the window's throughput in tokens per second (generation, text, reasoning) with each rate's coverage — summed over the bucket's sessions before dividing, and omitted when none of them was timed. Breakdowns are `byProfile`, `byModel`, `byHarness` and `byType` (`local` / `sandbox` / `ci`), plus `byDay` only when `groupBy` includes `\"day\"`: UTC calendar days (`YYYY-MM-DD`, the only timezone rule), ascending and sparse (a day with no usage snapshot is absent, never a zero row). The first and last day are partial because the window is rolling; spend between two snapshots lands on the day of the later one, and for monotonic counters the days sum to `total`.",
      pitfalls: [
        "It is a local estimate from per-session usage snapshots, not the provider's bill; tokens of a model with no catalog price are counted in `unpricedTokens`, never as zero cost. `byType` is a derived heuristic too, not a persisted field, and the same classifier labels the Langfuse trace: `origin`, trimmed and lowercased, starting `ci:` is `ci`; starting `sandbox:` is `sandbox`; otherwise any `sandbox*` field (`sandboxId`, `sandboxDeliveryTarget`, `sandboxConfig`, `sandboxRepoRoot`, …) that is present and non-null is `sandbox`; everything else (including an unknown or absent origin, or a null/empty sandbox field) is `local`. Historical sessions whose sidecar predates the sandbox fields are classified from whatever was captured (usually `origin` only).",
        "`window` is `<int><s|m|h|d|w>` such as `30m` or `2w`, or an ISO-8601 duration such as `P7D`; anything else returns an `invalid_window` error.",
        "`probe: true` makes one small live call per Anthropic OAuth profile to refresh `remaining`, which spends a little of that profile's own rate limit; the default reads the last-seen value only.",
        "A scoped orchestrator only sees the sessions of its own subtree.",
        "`githubEgress` counts the daemon's own GitHub CLI calls since it started; `unattributed` is only filled after the first 5-minute `gh api rate_limit` reconciliation and is the part of the provider's consumption the daemon did not make; the counts are kept for 24 hours, so a longer `window` is clamped (`githubEgress.windowMs` vs `requestedWindowMs`).",
      ],
    },
  },
})
