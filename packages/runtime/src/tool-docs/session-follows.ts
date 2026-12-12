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
    "For a short wait, call `session_monitor` with the ids; it returns on the first event or after its timeout, and you call again.",
    "For a sweep, call `session_events_poll`, keep `nextCursor`, and pass it as `since` next time (also to `session_monitor`, to miss nothing).",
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
      returns: "The session that fired, the event and why; `timedOut` when nothing happened.",
      pitfalls: [
        "At most 20 sessions per call, `timeoutMs` from 1000 to 49000 (default 25000).",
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
          label: "Wake on task board changes",
          args: { selector: { boardId: "release-board" }, events: ["task-changed"] },
          outcome: "A `task-changed` for that board wakes you.",
        },
      ],
      returns: "The follow record: keep its id or `key` for `session_unfollow`.",
      pitfalls: [
        "A follow expires after 7 days unless `expiresAt` says otherwise; an upsert by `key` keeps the old expiry.",
        "Your own events are never delivered; your descendants' only with `excludeFollowerChildren: false`.",
        "The `selector` needs one of `sessionIds`, `all`, `cwdPrefix` or `boardId`. `all` covers sessions spawned later.",
        "`urgency: \"fyi\"` is per follow: its events are delivered in their own digest (inbox only, no turn), never merged into a `next-turn` digest from another follow of yours.",
        "A follow on explicit `sessionIds` removes itself once all of them have ended (exited, killed or crashed) and the last digest is delivered; pass `untilExit: false` to keep it. It has no effect for `all`, `cwdPrefix` or `boardId`. Follows survive a daemon restart.",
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
