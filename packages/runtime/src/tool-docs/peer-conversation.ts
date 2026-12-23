import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `conversation-tools.ts` (every tool claim), `conversation-runner.ts`
 * (run lifecycle, journal, resume, spending ceilings, named floor rules),
 * `conversation-seat-host.ts` (how seats run: fixed values, the OpenRouter
 * guard, the per-profile ceiling), `tool-profiles.ts` (profile),
 * `packages/conversation/CONTRACT.md` (request, stop rules, resume).
 */
const request = {
  participants: [
    { id: "participant-a", instructions: "You argue for. Two sentences.", context: "Invented case.", harness: "<your-harness>", profile: "<your-profile-id>", exposure: "local" },
    { id: "participant-b", instructions: "You argue against. Two sentences. Write DONE when convinced.", context: "Invented case.", harness: "<your-harness>", profile: "<your-profile-id>", exposure: "local" },
  ],
  order: "alternate",
  stop: { maxTurns: 8, endMarker: "DONE", turnTimeoutMs: 120000, totalTimeoutMs: 900000 },
  subject: { title: "An invented subject", sensitivity: "public" },
}

export const peerConversationToolDoc = defineToolFamilyDoc({
  family: "peer-conversation",
  title: "Conversations: agents speaking in turns on one thread",
  summary:
    "Have a few agents talk to each other, each in a read-only seat of its own, either in one go to a stop rule or step by step with you deciding after every reply.",
  whenToUse: [
    "Run a bounded exchange between two or more agents on an invented or public subject (a debate, an interview, a role play) and read the thread.",
    "Check or edit each reply before it enters the thread, or speak for one participant yourself.",
    "Continue a conversation that a daemon restart or a cancel cut short.",
  ],
  workflow: [
    "In one go: call `conversation_run` with a `request`; it returns `conversationId` at once. Poll `conversation_status` until `status` leaves `running`, then read `report.thread` and `report.stopReason`.",
    "Step by step: call `conversation_open`, then `conversation_turn` (`propose`, then `accept`, `replace`, `revise` (with an `instruction`) or `withdraw` with the returned `proposalId`) until a stop reason shows, then `conversation_close`.",
    "To stop one, call `conversation_cancel`; to continue an `interrupted`, `cancelled` or `failed` one, call `conversation_run` or `conversation_open` with `resume: <conversationId>`.",
  ],
  cliCommands: [],
  seeAlso: ["jury", "conversation", "sessions"],
  tools: {
    conversation_open: {
      effect: "external",
      examples: [
        {
          label: "Open a step-by-step conversation",
          args: { request: { ...request, order: "floor" } },
          outcome: "Returns `{ conversationId, status: \"open\", participants, journal }`. Nobody has spoken yet.",
        },
        {
          label: "Reopen one after a restart",
          args: { resume: "conv-20261207120000-ab12cd" },
          outcome: "Rebuilds the thread from the journal and goes on in fresh seat sessions.",
        },
      ],
      returns: "`conversationId`, `participants` (with `held`), `recipients`, `dropped`, `journal`, `spentUsd`.",
      pitfalls: [
        "A `private` subject is sent only to participants whose `exposure` is in `allowExposure` (default `[\"local\"]`); the open is refused with `policy-refused` unless `partial: true`.",
        "A Claude seat routed through OpenRouter is refused (class `policy`); Claude runs through the Claude Code adapter and a subscription.",
        "A seat is read-only, has no daemon tool, no skill and no workspace rules, and works in a temporary directory that holds only its own package.",
      ],
    },
    conversation_turn: {
      effect: "external",
      examples: [
        {
          label: "Ask a participant to speak, without entering the reply",
          args: { conversationId: "conv-20261207120000-ab12cd", action: "propose", speaker: "participant-a" },
          outcome: "Returns `{ proposal: { proposalId, speaker, seq, content }, pending: true }`. The thread and the journal are untouched.",
        },
        {
          label: "Enter the reply as it is",
          args: { conversationId: "conv-20261207120000-ab12cd", action: "accept", proposalId: "proposal-1" },
          outcome: "Enters the reply at `seq`; `stopReason` shows when a stop rule ended the conversation.",
        },
      ],
      returns: "`status` (`open` or `stopped`), `stopReason`, `spentUsd`, `turnsByParticipant`, `held`, `thread` (last 20 replies); `proposal` or `dropped` after `propose`.",
      pitfalls: [
        "One proposal at a time (`pending-proposal`); settle it before asking anyone else.",
        "A replaced or withdrawn reply is kept in the journal as `retracted`, never shown to the other participants; its author is told on its next turn.",
        "`revise` asks the same participant, in the same session, to rewrite its proposal following your `instruction`: you get a new `proposalId` to settle, the original is journalled `retracted` (`revised`). If the rewrite fails (`revision-failed`) the original stays pending; `maxRevisions` on `conversation_open` (default 3) bounds the attempts per turn (`revision-limit`).",
        "A participant that fails after one retry leaves the conversation: `propose` answers `dropped` with its class.",
        "`say` works only on a participant you took with `hold` (`not-held` otherwise).",
      ],
    },
    conversation_close: {
      effect: "write",
      examples: [
        {
          label: "End a conversation and read it",
          args: { conversationId: "conv-20261207120000-ab12cd" },
          outcome: "Kills the seat sessions and returns the run with its `report`; `stopReason` is `caller-closed` unless a rule ended it earlier.",
        },
      ],
      returns: "The run view: `status`, `stopReason`, `report` (thread, cost per participant, dropped, traces).",
      pitfalls: ["The journal is kept: `conversation_open { resume }` reopens it."],
    },
    conversation_run: {
      effect: "external",
      examples: [
        {
          label: "Run to a stop rule and poll later",
          args: { request },
          outcome: "Returns `{ conversationId, status: \"running\", journalPath }` at once. Poll `conversation_status`.",
        },
        {
          label: "Continue an interrupted conversation",
          args: { resume: "conv-20261207120000-ab12cd", wait: true },
          outcome: "Replays the journal without calling anyone, continues in fresh sessions, returns the report.",
        },
      ],
      returns: "Without `wait`: `conversationId`, `status`, `journalPath`. With `wait`: the run view (`status`, `stopReason`, `report`), or, when the wait outlasts the host's detach threshold, a detached result with a job id.",
      pitfalls: [
        "A `wait: true` call that outlasts the threshold returns a job id and you are prompted with the report when the run ends; the `conversationId` is in that report, and before then it is the newest running entry of `conversation_status` without an id (that call lists recent runs). Do not loop on it.",
        "`tool_job_cancel` ends only the job, never the run: the conversation keeps running and spending. To stop it call `conversation_cancel` with the `conversationId`.",
        "After a daemon restart the job is reported `host-restart` and the run reads `interrupted`: continue it with `conversation_run { resume }`.",
        "`stop` always needs `maxTurns`, `turnTimeoutMs` and `totalTimeoutMs`: a conversation always ends.",
        "For `order: \"floor\"` pass `floor`: `least-spoken` (default), `round-robin` or `{ moderator: <id> }` (the moderator names the next speaker with a line `NEXT: <id>`; a reply that names nobody valid closes the conversation).",
        "A conversation stopped by `max-spend` or `max-turns` continues with `resume` and a higher `maxSpendUsd` (or a higher `stop.maxTurns` in `request`).",
      ],
    },
    conversation_status: {
      effect: "read",
      examples: [
        {
          label: "Read one run",
          args: { conversationId: "conv-20261207120000-ab12cd" },
          outcome: "While running: `status`, `turnsCompleted`, `spentUsd`, `sessionIds`. Once settled: also `stopReason` and the full `report`.",
        },
        {
          label: "List recent runs",
          args: { limit: 10 },
          outcome: "Returns `{ runs }`, compact rows without the report.",
        },
      ],
      returns: "`status` (`running`, `open`, `done`, `failed`, `cancelled`, `interrupted`), `stopReason` and `report` once settled.",
      pitfalls: ["A run the daemon lost to a restart reads `interrupted`, with the replies already journaled kept."],
    },
    conversation_cancel: {
      effect: "write",
      examples: [
        {
          label: "Cancel a running conversation",
          args: { conversationId: "conv-20261207120000-ab12cd" },
          outcome: "Kills the seat sessions and returns `{ conversationId, cancelled, status }`; `cancelled: false` when it was not live.",
        },
      ],
      returns: "`cancelled` (true only if the run was live) and the run's `status` after the call.",
      pitfalls: ["The journal is kept: the run can be resumed."],
    },
  },
})
