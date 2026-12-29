import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `orchestration-tools.ts` (`session_events_poll`, `session_monitor`),
 * `session-follow-tools.ts` (follow tools), `session-follow.ts`,
 * `docs/cli/verbs/sessions.md` (CLI).
 */
export const sessionFollowsToolDoc = defineToolFamilyDoc({
  family: "session-follows",
  title: "Session events: wait, poll and follow",
  summary:
    "Wait for other sessions to finish a turn or exit without polling: block on a few of them, sweep recent events, or register a follow that wakes you.",
  whenToUse: [
    "You started helper sessions and need to know when one of them ends its turn.",
    "Check quickly what changed across sessions since your last look.",
    "Be woken automatically, later, when sessions end turns, crash or open a PR, without staying in a loop.",
  ],
  workflow: [
    "To wait for a session, call `session_monitor` with the ids once. It answers on the first event; if nothing happens within the detach threshold (10 s by default) the call returns a detached result with a job id, you carry on, and the event wakes you later with a job report. Do not loop on it.",
    "For a sweep, call `session_events_poll`, keep `nextCursor`, and pass it as `since` next time (also to `session_monitor`, to miss nothing). Events of an app the caller cannot reach are omitted.",
    "For a long wait, call `session_follow` once: digests then arrive as messages. `session_follows` lists them and `session_unfollow` removes one by its `fol_` id or key.",
  ],
  cliCommands: [
    {
      verb: "sessions",
      command: "agentproto sessions wait <id-or-name>... --until turn-end --any",
      note: "Scriptable blocking wait with no 49 s cap; prefer it to looping on `session_monitor` when you have a shell.",
    },
  ],
  seeAlso: ["session-observe", "messaging", "ap-wait-fanin", "ap-wait-durable"],
  tools: {
    session_monitor: {
      effect: "read",
      examples: [
        {
          label: "Wait for either of two helpers to end a turn",
          args: { sessionIds: ["sess_abc123", "sess_def456"], event: "turn-end", timeoutMs: 30000 },
          outcome: "Returns on the first matching event for a watched session, or with `timedOut` after 30 s.",
        },
        {
          label: "Resume without missing an event",
          args: { sessionIds: "sess_abc123", since: 120 },
          outcome: "An event already emitted after cursor 120 is returned at once.",
        },
      ],
      returns: "The session that fired, the event and why; `timedOut` when nothing happened. Past the detach threshold: a detached result with a job id, then a job report with that same payload when the event comes.",
      pitfalls: [
        "At most 20 sessions per call, `timeoutMs` from 1000 to 49000 (default 25000). `timeoutMs` bounds only the blocking part: a value below the detach threshold keeps the synchronous answer (and the `timedOut` result), and once detached the wait lasts until the event, the follow's lifetime (7 days) or `tool_job_cancel`.",
        "Monitoring only idle sessions stays a short blocking wait: if every watched session is idle (its turn already ended, nothing queued, no open job), dead or unknown, or is you, the call does not detach and answers `timedOut` as before; look at the sessions then instead of waiting again. This holds even with detach set to always: a wait nothing can end stays synchronous. A standing `session_follow` on the same event still sends its own digest, so you get two prompts: that is by design. While a monitor is detached the watched session no longer shows you as a watcher (display only); you show an open job instead. A detached monitor is a one-shot follow for you on the watched ids (children of yours included). It fires once and is then gone; the job report is then your only prompt for that event. It appears in `session_follows` while it is open. It does not survive a daemon restart as a job (the job is reported `host-restart`); the follow then delivers a normal digest once.",
        "A detached monitor fails at once if no id is a known session or the only one is you, and fails when every watched session ended without a matching event.",
        "`turn-end` also matches `awaiting-input`. A turn that ended empty or with reason `error` comes back as an error result carrying the details.",
      ],
    },
    session_events_poll: {
      effect: "read",
      examples: [
        {
          label: "Start from now",
          args: {},
          outcome: "Returns `{ events, nextCursor }`; with no `since` only events after this call are returned later, so keep `nextCursor`.",
        },
        {
          label: "Only exits and turn ends of two sessions",
          args: { since: 120, sessionIds: ["sess_abc123", "sess_def456"], types: ["turn-end", "exited"], limit: 100 },
          outcome: "Events after cursor 120 for those sessions and types.",
        },
      ],
      returns: "`events` and `nextCursor` to pass as `since` next time.",
      pitfalls: [
        "`limit` is 1 to 200, default 50. `full` is accepted but changes nothing.",
        "Events that do not belong to a session (cron, task, activity changes) are kept for a scoped caller.",
      ],
    },
    session_follow: {
      effect: "write",
      examples: [
        {
          label: "Be woken when any of two helpers ends a turn",
          args: { selector: { sessionIds: ["sess_abc123", "sess_def456"] }, events: ["turn-end", "exited", "crashed"], key: "helpers" },
          outcome: "Returns the follow with its `fol_` id; digests are coalesced over 15 s and wake you for a turn.",
        },
        {
          label: "Skim everything quietly",
          args: { selector: { all: true }, urgency: "fyi", exclude: { labels: ["review:pr"] } },
          outcome: "Digests land in your inbox and never start a turn; root sessions only by default.",
        },
        {
          label: "Never miss a task-creation burst",
          args: { selector: { all: true }, events: ["task-burst"], permanent: true, urgency: "fyi" },
          outcome: "A `task-burst` digest on each alert, on any board, for as long as the follow exists.",
        },
        {
          label: "Wake on task board changes",
          args: { selector: { boardId: "release-board" }, events: ["task-changed"] },
          outcome: "A `task-changed` for that board wakes you.",
        },
      ],
      returns: "The follow record: keep its id or `key` for `session_unfollow`.",
      pitfalls: [
        "A follow expires after 7 days unless `expiresAt` says otherwise; an upsert by `key` keeps the old expiry. Your own events are never delivered; your descendants' only with `excludeFollowerChildren: false`.",
        "The `selector` needs one of `sessionIds`, `all`, `cwdPrefix` or `boardId`. `all` covers sessions spawned later. Every explicit `sessionIds` entry must exist. An `unknown_sessions` error lists unknown IDs and leaves the follow unchanged.",
        "`task-burst` (a task-creation burst alert, any board) is never in the default events: ask for it with `events: [\"task-burst\"]` and a selector without `boardId`. `permanent: true` (operator and its delegates only, refused otherwise) means no expiry. If the follower is archived, replaced or forgotten, the follow moves to its live successor, or stays in place with its digests parked in `follows-parked.jsonl` until one takes over.",
        "`urgency: \"fyi\"` is per follow: its events are delivered in their own digest (inbox only, no turn), never merged into a `next-turn` digest from another follow of yours.",
        "A follow on explicit `sessionIds` removes itself once all of them have ended (exited, killed or crashed) and the last digest is delivered; pass `untilExit: false` to keep it. It has no effect for `all`, `cwdPrefix` or `boardId`. Follows survive a daemon restart. With `skipEmptyTurns: true` (default), a completed turn is also dropped when its whole final message matches `silentTurns.texts` or it called one of `silentTurns.tools` (unioned with the daemon `follow.silentTurns` lists); questions, errors, awaiting-input turns and PR events are never hidden that way.",
      ],
    },
    session_follows: {
      effect: "read",
      examples: [
        {
          label: "My follows",
          args: { follower: "sess_abc123" },
          outcome: "Selector, events and batch window of each follow of that follower.",
        },
      ],
      returns: "Follows with their ids and keys.",
    },
    session_unfollow: {
      effect: "write",
      examples: [
        {
          label: "Stop a follow by key",
          args: { id: "helpers" },
          outcome: "The follow is removed; an unknown id is reported, not thrown.",
        },
      ],
      returns: "Whether something was removed.",
      pitfalls: ["A key matches only your own follows; remove another follower's follow by its `fol_` id."],
    },
  },
})
