import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `message-tools.ts` (every tool claim),
 * `docs/mcp-tools/message_parent.md`, `agent-tools.ts` (`message_parent`),
 * `tool-profiles.ts` (profile), `docs/cli/verbs/sessions.md` (CLI).
 */
export const messagingToolDoc = defineToolFamilyDoc({
  family: "messaging",
  title: "Messages between sessions and the inbox",
  summary:
    "Send typed, daemon-attested messages up to a parent, to a neighbour or by label, reply in a thread, and read, wait on or acknowledge your inbox.",
  whenToUse: [
    "A child reports a result, question or blocker to the session that spawned it.",
    "Two sessions of the same workspace or tree exchange a message without driving each other.",
    "A supervisor blocks until its children have reported, without ending its turn.",
  ],
  workflow: [
    "A child calls `message_parent` (or a peer calls `message_send` with `to`); the daemon attests the sender.",
    "The recipient reads it as its own turn, or calls `inbox_wait` / `inbox_list` to take it while it works.",
    "Answer with `message_reply` using the message `id` as `replyTo`; the thread keeps its `correlationId`.",
    "Call `inbox_ack` for what is handled; a supervisor calls `inbox_wait` and, if it detaches, is woken by a report instead of looping.",
  ],
  cliCommands: [
    {
      verb: "sessions",
      command: "agentproto sessions message <id-or-name> \"<text>\" --kind notice",
      note: "A human sends a message to a session; `agentproto sessions inbox <id-or-name> --ack all` reads and acks an inbox.",
    },
  ],
  seeAlso: ["agent", "ap-wait-fanin", "ap-wait-durable"],
  tools: {
    message_parent: {
      effect: "write",
      examples: [
        {
          label: "Report a finished job to the parent",
          args: { message: "Fixed in PR #123, all tests green.", kind: "done" },
          outcome: "Delivered to the session that spawned you; no id needed. The result reports the urgency tier actually applied.",
        },
        {
          label: "Raise a blocker",
          args: { message: "I need the staging credentials to continue.", kind: "blocker" },
          outcome: "A blocker or question defaults to `steer`: injected into the parent's running turn when its harness supports it (unless a human opened that turn: then it waits for the next one).",
        },
        {
          label: "Inbox-only note",
          args: { message: "Halfway through the migration.", kind: "notice", urgency: "fyi" },
          outcome: "Lands in the parent's inbox without waking it.",
        },
      ],
      returns: "`urgencyApplied` (the tier actually used) and the relay result, or an error when there is no live parent.",
      pitfalls: [
        "`interrupt: true` cancels the parent's turn only when `defaults.messaging.agentInterrupt` is `allow`; otherwise it is delivered as `steer`.",
        "A message from a session never steers into a turn a human opened: it stays queued and runs as its own turn afterwards. An explicit `interrupt: true`, when allowed, still cancels that turn.",
        "During compaction, even granted interrupts and steers wait for the next turn.",
        "A dead parent's report goes to its live successor, else the nearest live ancestor, and you are re-parented onto it.",
        "A session started by a schedule (a cron job or a routine) has no parent. `kind: \"blocker\"` there declares that the run failed: the run is recorded as `errored` (`reason: \"declared-failure\"`) and the job's live owner, else its creator session, else the operator webhook is told once (`delivered`: `owner`, `creator`, `operator` or `none`). Another kind is delivered to a live owner or creator, and is refused when there is none.",
      ],
    },
    message_send: {
      effect: "write",
      examples: [
        {
          label: "Message a direct child by session id",
          args: { to: "sess_0196a1b2", text: "Use the v2 endpoint, not v1.", kind: "notice" },
          outcome: "Returns `{ ok, messageId, to, relation, delivered, queued, urgencyApplied }`.",
        },
        {
          label: "Address a peer by operator label, with a structured payload",
          args: {
            to: "label:reviewer",
            text: "Please review PR 123.",
            kind: "question",
            data: { pr: 123, repo: "owner/name" },
          },
          outcome:
            "Resolves to the one live session carrying that operator label; the label survives a restart that changes the session id.",
        },
        {
          label: "Answer a message at the reply address it declared",
          args: {
            to: "cc:a566c318-da3a-40c1-9128-30a48e8def12",
            replyTo: "msg_0196a1b2c3d4",
            text: "Here is the answer.",
          },
          outcome:
            "A received message from an unverified sender may carry a declared reply-address (`cc:<id>`); `message_send` with that address as `to` and the message id as `replyTo` is admitted for that address only, delivered labelled unverified and capped at steer.",
        },
      ],
      returns: "`messageId`, `delivered`, `queued`, `urgencyApplied` and `relation` (how the pair is connected).",
      pitfalls: [
        "A root session, or one sharing a workspace with the row, may write FIRST to a Claude Desktop conversation (`claude-desktop` or `cc:<id>`, listed by `session_list {includeExternal:true}`; address one by `to: \"title:<text>\"`, an exact or unique-substring title, refused with the candidates when ambiguous): the result carries `recipientUnverified`, the urgency is capped at steer and the chat reads it with `inbox_list` / `inbox_wait`.",
        "It reaches only the tree (parent, direct children), same-workspace sessions while `defaults.messaging.allowSameWorkspace` is on, or a configured peer group; it grants no control over the recipient.",
        "Never set the sender: the daemon attests it from your session identity.",
        "During compaction, steering and interruption defer to `next-turn`. Inbox-only notices still wait for a regular turn.",
        "A message from a session never steers into a turn a human opened: it stays queued and runs as its own turn afterwards. An explicit `interrupt: true`, when allowed, still cancels that turn.",
        "`urgency: interrupt` is downgraded to `steer` unless the operator allows agent interrupts. Check `urgencyApplied`.",
      ],
    },
    message_reply: {
      effect: "write",
      examples: [
        {
          label: "Answer a received message",
          args: { replyTo: "msg_0196a1b2c3d4", text: "Done, see the PR.", kind: "done" },
          outcome: "Routed back to the original sender, on the same thread (`correlationId`).",
        },
        {
          label: "Answer a message that declared a reply address",
          args: { replyTo: "msg_0196a1b2c3d4", text: "Done, see the PR." },
          outcome:
            "When the original carries a declared reply-address (e.g. `cc:<id>` from the shared Claude Desktop identity), the reply routes there — the one chat that wrote — instead of the shared identity's inbox.",
        },
        {
          label: "Answer from a Claude Desktop conversation",
          args: { replyTo: "msg_0196a1b2c3d4", text: "Done.", declaredSender: "cc:<your session id>" },
          outcome:
            "A Desktop chat calls tools as the shared `claude-desktop` identity, so the original is looked up on the `cc:<id>` row that received it. Without `declaredSender` the call fails with `unknown_message` and says so.",
        },
      ],
      returns: "Same shape as `message_send`.",
      pitfalls: ["`replyTo` is the message `id` shown in its header (`msg_...`), not a session id."],
    },
    inbox_list: {
      effect: "read",
      examples: [
        {
          label: "See what the children have sent",
          args: { from: "children", kind: ["done", "blocker"] },
          outcome: "Returns `{ messages }`, oldest first; each has `id`, `from`, `kind`, `urgency`, `text`, `data`, `correlationId`.",
        },
      ],
      returns: "`messages[]`.",
      pitfalls: ["Reading does not ack; the same messages come back until `inbox_ack` or a turn consumes them."],
    },
    inbox_ack: {
      effect: "write",
      examples: [
        {
          label: "Ack handled messages",
          args: { ids: ["msg_0196a1b2c3d4"] },
          outcome: "Returns `{ acked }`. A message still waiting to be delivered as a turn is dropped from that queue too.",
        },
        {
          label: "Ack everything after a wake with nothing to do",
          args: { ids: "all", noop: true },
          outcome: "The host records the wake as a silent turn instead of mistaking the ack for work.",
        },
      ],
      returns: "`acked`: the ids actually removed.",
    },
    inbox_wait: {
      effect: "write",
      examples: [
        {
          label: "Block until a child reports, up to 30 seconds",
          args: { from: "children", kind: ["done", "blocker"], timeoutMs: 30000 },
          outcome: "Returns `{ messages, timedOut, pendingChildren }`; at once when a match is already waiting.",
        },
        {
          label: "Wait for a child without time limit, woken after one hour at the latest",
          args: { from: "children", wakeAfterMs: 3600000 },
          outcome: "If nothing matches within the detach threshold, returns a job; a report wakes you at the first matching message, or as timed out after an hour.",
        },
      ],
      returns:
        "`messages`, `timedOut`, and `pendingChildren` (children still working). Past the detach threshold (10 s by default) the call returns a job and you end your turn: a report wakes you.",
      pitfalls: [
        "`timeoutMs` is 1000 to 49000 (default 25000) and bounds only the blocking part, never the detached wait. A `timeoutMs` below the threshold keeps the synchronous answer; at exactly the threshold (10 000 ms) either outcome can happen. Do not loop `inbox_wait`: when it detaches, wait for the report.",
        "The report of a detached wait names the first matching message (id, sender, kind, correlation id, excerpt) and does NOT consume or ack it: the message is delivered separately, as a turn or in your inbox. Do not handle it twice.",
        "`fyi` messages never wake a detached wait, whatever the filter (the blocking wait does return a matching `fyi`).",
        "`wakeAfterMs` (1000 to 86400000) counts from the moment the call detaches; the job then settles as timed out and lists the children still working. No effect on a call that returns synchronously. Without it a detached wait has no time limit.",
        "In the blocking phase returned messages are acked by default (`ack: false` keeps them). A second blocking `inbox_wait` of yours while a job is open also takes a matching message, so the job's report may name a message already returned.",
      ],
    },
  },
})
