import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `packages/sentinel/src/sentinel-tools.ts` (watch, list, routes,
 * unwatch, poll_now), `sentinel-adapters.ts` (list_sentinel_adapters,
 * setup_sentinel_provider), `sentinel-store.ts` (default expiry),
 * `tool-profiles.ts` (profiles).
 */
export const sentinelToolDoc = defineToolFamilyDoc({
  family: "sentinel",
  title: "Sentinels (event watches that wake a session)",
  summary:
    "Watch a GitHub PR or repo, or another session's lifecycle, and deliver matching events into a session's inbox until the watch ends.",
  whenToUse: [
    "Wake a session when CI, a review or a close lands on a pull request, without polling it by hand.",
    "Wake a supervisor when a known child session finishes a turn, awaits input or exits.",
    "Check which provider carries a subject, force a poll now, or stop a watch.",
    "Configure a provider that needs a credential (agentpush) and check which providers are ready.",
  ],
  workflow: [
    "Call `list_sentinel_adapters` to see which providers are ready; if the one you need is not, a human gives you its credential and you call `setup_sentinel_provider`.",
    "Call `sentinel_watch` with `prUrl` (PR sugar) or a raw `subject`; keep the returned `sentinel.id` (`sen_...`).",
    "Call `sentinel_list` to read `status`, `eventCount`, `lastEventTs` and `lastError`; call `sentinel_poll_now` to force a check instead of waiting for the next tick.",
    "Call `sentinel_unwatch` with the `id` when the watch is no longer needed; call `sentinel_routes` with `explain` to see why a provider was or would be chosen.",
  ],
  cliCommands: [
    {
      verb: "sentinel",
      command: "agentproto sentinel watch pr <url> --session <id>",
      note: "Same watch from the shell; `--session` is required there because a CLI call has no calling session to default to.",
    },
    {
      verb: "sentinel",
      command: "agentproto sentinel list",
      note: "List sentinels; `agentproto sentinel status <id>` shows one and `agentproto sentinel rm <id>` stops it.",
    },
    {
      verb: "sentinel",
      command: "agentproto sentinel routes explain <subject>",
      note: "Read-only explanation of which provider carries a subject.",
    },
  ],
  seeAlso: ["ap-sentinel", "ap-reactions", "ap-cron", "ap-tunnels"],
  tools: {
    sentinel_watch: {
      effect: "write",
      examples: [
        {
          label: "Wake this session when CI or a review lands on a PR",
          args: { prUrl: "https://github.com/example-org/example-repo/pull/42" },
          outcome:
            "Returns `{ ok: true, sentinel }`. The subject becomes `github:example-org/example-repo#42`, `types` default to the PR set, `until` is `subject_terminal`, and delivery goes to the calling session.",
        },
        {
          label: "Wake a supervisor when a child session ends a turn or exits",
          args: { subject: "session:sess_child456", sessionId: "sess_supervisor789", urgency: "next-turn" },
          outcome:
            "Uses the `session` provider; the watch expires once the child exits. `sessionId` is who is woken, the id inside `subject` is who is watched.",
        },
        {
          label: "Watch issue comments on a whole repo, batched, until stopped",
          args: {
            subject: "github:example-org/example-repo",
            types: ["github.issue_comment.*"],
            until: "never",
            batchMs: 30000,
            provider: "webhook",
          },
          outcome:
            "Events in a 30 second window reach the session as one message. A not-ready `webhook` fails with its setup error, it never falls back.",
        },
      ],
      returns:
        "`sentinel` with `id` (`sen_...`), `provider`, `status`, `match`, `until`, `target`, `expiresAt` and a shadow `route` stamp (`applied: false`, it never changes the provider used), plus `reused: true` when an existing sentinel was returned, `emits` (the types this provider sends for the subject) and, when not empty, `neverSent` (the requested or default types it never sends: read it, those will not wake you). One event reaches one session once, even when several sentinels match it. On failure `{ ok: false, error, message }` (`missing_subject`, `ambiguous_subject`, `invalid_pr_url`, `no_caller_identity`, `session_not_alive`, `unknown_provider`, `provider_create_failed`, `provider_not_ready`, `unknown_types`, `types_never_sent`).",
      pitfalls: [
        "Give exactly one of `subject` and `prUrl`; both or neither is an error. The delivery session must be alive when you call; a session that has exited gives `session_not_alive`. The provider is checked too: with `gh` missing or logged out, `local-gh` answers `provider_not_ready` until `gh auth login` is run. An auto-watch made meanwhile is listed `awaiting_login`, then turns `active` by itself.",
        "A sentinel that delivers to a session always gets an `expiresAt` 7 days after creation when you give none, even with `until: \"never\"`; pass a later `expiresAt` for a longer watch. A target that was closed, archived or replaced is never resumed: its event goes to the successor when alive, else (no successor) to its live parent, else it is parked; a successor that is not alive gets it parked, not forwarded to the parent.",
        "A `types` name that no provider of the subject can send (`pr.merged`, `ci.failed`) is refused with `unknown_types`, naming the right one when obvious (a merge is `github.pull_request.closed` with `data.merged`); nothing is created. The `session` provider emits only `session.turn.ended`, `session.awaiting_input` and `session.exited` for a `session:` subject. GitHub subjects use `github.<event>.<action>` names such as `github.pull_request.closed` or `github.check_suite.completed`. Types the chosen provider never sends are listed in `neverSent`, and refused with `types_never_sent` when none can arrive. A daemon older than this check still stores them silently. For a PR give `prUrl` alone. Matching is exact, or a glob where `*` is the only wildcard. A narrowed PR watch must keep `github.pull_request.closed`: without it the terminal event is filtered out and the watch does not end on the close.",
        "`local-gh` does not send `github.issue_comment.created` or `github.pull_request.synchronize`, and a PR watch gets no `github.workflow_run.completed` (a repo watch gets the failed runs that belong to no PR): a comment or a push wakes nobody, the check verdict of the new head does. Choose `webhook` or `agentpush` to get them.",
        "Watching a subject the target session already watches (for example a PR the daemon auto-watched when the session opened it) returns that sentinel with `reused: true` instead of a second one, also when both requests arrive together (a hook that watches the PR right after `gh pr create`): `types` are unioned, the more eager `urgency` and `until: \"never\"` win, a given `batchMs` or `expiresAt` replaces the old value. An explicit `provider` other than the existing one's creates a separate sentinel.",
      ],
    },
    sentinel_list: {
      effect: "read",
      examples: [
        {
          label: "Find the watches of one PR, or of one session",
          args: { subject: "github:example-org/example-repo#42" },
          outcome:
            "Returns `{ ok: true, sentinels, total, endedOmitted }` (plus `truncated: true` when cut, and `feeds`, the health of each push feed, only when no filter is given or `includeFeeds: true`); each row has `id`, `provider`, `status`, `match`, `until`, `target`, `eventCount`, `lastEventTs`, `lastError`, `expiresAt`.",
        },
      ],
      returns:
        "`sentinels[]` newest first; a webhook target is redacted to `url` plus `hasSecret` and also carries `deliveryStatus`. `total` counts the matching records, `endedOmitted` the expired ones left out.",
      pitfalls: [
        "Filters `sessionId` (delivery target), `status` (one or several), `subject` (exact, a trailing `*` prefix, or a PR URL) combine with AND. Expired records are left out unless `status` names `expired` or `includeEnded: true`.",
        "The answer is cut at `limit` (default 50, `0` = no cut) and says `truncated: true`. An empty list with `endedOmitted > 0` is not \"no watch\": ask for the ended ones. A daemon older than this change ignores the filters and returns every record.",
      ],
    },
    sentinel_routes: {
      effect: "read",
      examples: [
        {
          label: "Show the effective routing table and provider readiness",
          args: {},
          outcome:
            "Returns the rules (config `sentinel.routes` first, then `builtin:` defaults), each provider's readiness and validator warnings.",
        },
        {
          label: "Explain how a subject would be routed",
          args: { explain: { subject: "github:example-org/example-repo#42", types: ["github.check_suite.completed"], site: "watch" } },
          outcome:
            "Returns `explain` with the winning rule, the providers walked with each rejection reason, and `legacy`, the provider the daemon actually uses today.",
        },
      ],
      returns: "A rule table, or one `explain` object whose `legacy` field names the provider really in use.",
      pitfalls: [
        "The router is shadow only: its choice is logged and explained but never applied, so `legacy` is the truth about the provider.",
      ],
    },
    sentinel_unwatch: {
      effect: "write",
      examples: [
        {
          label: "Stop a sentinel",
          args: { id: "sen_01EXAMPLE" },
          outcome: "Returns `{ ok: true, removed: true, id }`; an unknown id returns `{ ok: false, error: \"not_found\" }`.",
        },
      ],
      returns: "`removed` and the `id`.",
      pitfalls: [
        "The record is removed even when the provider-side cancel fails or is unreachable; the remote delete is retried in the background.",
      ],
    },
    sentinel_poll_now: {
      effect: "write",
      examples: [
        {
          label: "Force a check and read one sentinel's state after it",
          args: { id: "sen_01EXAMPLE" },
          outcome: "Returns `{ ok: true, polled: true, sentinel }` with the post-poll `eventCount` and `lastError`.",
        },
        {
          label: "Force a check without naming a sentinel",
          args: {},
          outcome: "Returns `{ ok: true, polled: true }`.",
        },
      ],
      returns: "`polled: true`, and `sentinel` when an `id` was given.",
      pitfalls: [
        "Every poll-capable sentinel is polled, not only the one named: `id` only chooses what is echoed back.",
        "A push provider's events do not wait for a poll; only poll-based providers gain from this.",
        "If a poll tick is already running, the call returns at once without a second poll.",
      ],
    },
    list_sentinel_adapters: {
      effect: "read",
      examples: [
        {
          label: "See which providers exist and which are ready",
          args: {},
          outcome:
            "Returns an array of providers (`local-gh`, `webhook`, `agentpush`, `generic-webhook`, `session`) with `status`, `info.capabilities` and, when not operational, `info.readiness.reason`.",
        },
      ],
      returns: "Per provider: `slug`, `status` (`supported`, `available` or `ready`), `info.capabilities` and `info.readiness`.",
      pitfalls: [
        "A provider that is installed but not operational (webhook without a public URL, agentpush without a key) is listed `available`, with the reason in `info.readiness`.",
        "Credentials are never returned.",
      ],
    },
    setup_sentinel_provider: {
      effect: "write",
      examples: [
        {
          label: "Store the agentpush key and choose poll delivery",
          args: { slug: "agentpush", apiKey: "<agentpush-api-key>", baseUrl: "", delivery: "poll" },
          outcome:
            "Returns `{ ok: true, slug, hint }` saying the provider is configured; the key is stored in a private file and never echoed.",
        },
        {
          label: "Point agentpush at another base URL",
          args: { slug: "agentpush", apiKey: "<agentpush-api-key>", baseUrl: "https://push.example.com", delivery: "" },
          outcome: "Same result; `baseUrl` must be an http(s) URL and an empty `delivery` keeps the default.",
        },
      ],
      returns: "`ok`, `slug` and a `hint`; never a field value.",
      pitfalls: [
        "Only `agentpush` (and a third-party provider that declares setup fields) is configurable; `local-gh`, `webhook` and `session` have no credentials to store.",
        "`delivery` is `poll` or `push`; `push` needs a public https daemon URL, else it polls.",
        "The schema asks for every field as a string, so send an empty string for one you do not set; an empty `apiKey` is refused for `agentpush`.",
      ],
      humanGate: {
        when: "when `slug` is `agentpush`",
        action:
          "The human creates an agentpush workspace API key and gives it to you; you never invent or look up one. For the `webhook` provider the human must also make a public daemon URL available (a named tunnel or `AGENTPROTO_PUBLIC_URL`) and a `gh` token with `admin:repo_hook`.",
      },
    },
  },
})
