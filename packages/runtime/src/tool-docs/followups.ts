import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `followups/tools.ts` (schemas and descriptions), `followups/ledger.ts`
 * (rules: evidence, redate bound over the lineage, who may close what),
 * `followups/approval-projection.ts` (approvals recorded as waits),
 * `followups/scheduler.ts` (timers, restart, late notices),
 * `followups/represent.ts` (presenting an unanswered wait again).
 */
export const followupsToolDoc = defineToolFamilyDoc({
  family: "followups",
  title: "Follow-ups: dated commitments and waits",
  summary:
    "Record what you owe at a date, or what you need from a human, in a ledger owned by your agent identity and not by your session.",
  whenToUse: [
    'You are about to say "I will come back to this on Thursday": record it so the daemon holds the date, not your memory.',
    "You need a human's answer to a question and want it kept visible instead of forgotten.",
    "You must push a date, or close a commitment with proof it was done.",
  ],
  workflow: [
    "Call `followup_open` with `kind: \"commitment\"` and `dueAt` or `dueIn`; keep the returned `id`.",
    "When the date comes the daemon notifies your agent identity, whichever session is alive (or none): a live session carrying your operator-assigned label gets a prompt; otherwise the daemon's configured launcher starts a fresh session, and the notice is delivered to it only once it carries that label. A human's answer (yes, no, or no answer before expiry) also reaches you this way, inside the prompt. A yes opens a commitment for you to act on it, 24 h by default.",
    "Call `followup_close` with `outcome: \"kept\"` and at least one `evidence` entry, or `released` / `broken` with a `reason`.",
    "If you truly need more time, call `followup_redate` with a `reason`; the count is bounded per commitment lineage.",
  ],
  cliCommands: [],
  seeAlso: ["approvals", "cron", "reach"],
  tools: {
    followup_open: {
      effect: "write",
      examples: [
        {
          label: "Promise to re-check a deployment in four hours",
          args: { kind: "commitment", title: "Re-check the staging deployment", dueIn: "PT4H", dedupeKey: "recheck-staging" },
          outcome: "Returns the record with `id`, `state: \"open\"`, `due: { at }` resolved from the daemon clock, and `lineage`.",
        },
        {
          label: "Ask a human to choose, and say what holds meanwhile",
          args: {
            kind: "wait",
            title: "Which plan for the migration?",
            options: [
              { id: "a", label: "Plan A, one big window" },
              { id: "b", label: "Plan B, in steps" },
            ],
            recommended: "b",
            ifUnanswered: "the migration stays unscheduled",
          },
          outcome: "A wait with a `question` subject, addressed to the default principal. It has no `outcome` until the human answers.",
        },
      ],
      returns: "The follow-up record: `id`, `state`, `due` (commitment) or `principal` and `subject` (wait), `lineage`, `history`.",
      pitfalls: [
        "A relative date is resolved by the daemon clock at opening; you never supply the current time.",
        "Your approvals are recorded as waits by the daemon with no call from you: do not open a wait for an approval.",
        "`owner` and `principal` are operator-only; an agent owns its own follow-ups and cannot choose the human.",
        "A session without an operator-assigned label (set by the operator, never by renaming) cannot own a follow-up: the call is refused with `no_agent_identity`.",
        "At most 50 open follow-ups per agent.",
      ],
    },
    followup_list: {
      effect: "read",
      examples: [
        {
          label: "Your open follow-ups",
          args: {},
          outcome: "`{ followups: [...] }` with one summary per follow-up; closed ones are omitted.",
        },
        {
          label: "Operator: one human's open waits, in the daemon's order",
          args: { principal: "owner" },
          outcome: "`{ waits: [...] }`: expires soonest first, then the one that blocks most, then the oldest, each with `blocks`.",
        },
      ],
      returns: "Summaries with `id`, `kind`, `state`, `title`, `due` or `subject`, `unanswered` and `flags`.",
      pitfalls: [
        "An agent lists its own follow-ups only; `owner` and `principal` filters are for the operator.",
        "A wait whose approval expired shows `unanswered` and still has no `outcome`: that is not an approval.",
        "`represent.reengagedAt` means nobody answered for the delay the operator set (`followups.represent.reengageAfter`, or its own value for your agent in `reengageByAgent`) and you were told, once: the card is not sent again. Find out why before asking anything again; it is not an answer.",
        "`represent` shows how many times the human was asked and whether the wait is in the `review` (calendar over, still open). The human's \"later\" and \"drop it\" answers come through their channel only: no tool here sets them.",
      ],
    },
    followup_get: {
      effect: "read",
      examples: [{ label: "Read one with its history", args: { id: "fu_0123456789abcdef0123" }, outcome: "The full record, `history` included; `followup_not_found` for an id that is not yours." }],
      returns: "The record. `outcome` is present only once it is closed.",
      pitfalls: ["Never infer consent from a missing `outcome` on a wait."],
    },
    followup_close: {
      effect: "write",
      examples: [
        {
          label: "Close a commitment as done, with proof",
          args: {
            id: "fu_0123456789abcdef0123",
            outcome: "kept",
            evidence: [{ kind: "commit", ref: "9f2c1ab" }],
          },
          outcome: "The record with `state: \"closed\"`, `outcome: \"kept\"` and the evidence stored `verified: false` unless the daemon can check that kind.",
        },
        {
          label: "Give up on a commitment",
          args: { id: "fu_0123456789abcdef0123", outcome: "released", reason: "The customer cancelled the order." },
          outcome: "Closed `released`; a new commitment with the same title inside 24 hours joins this lineage and inherits its redate count.",
        },
      ],
      returns: "The closed record.",
      pitfalls: [
        "`kept` without evidence is refused (`evidence_required`); `released`, `broken` and `withdrawn` need a `reason`.",
        "You cannot close a wait as answered, declined or dropped; only the human's own answer does.",
        "A wait that stands for an approval closes by itself when the approval resolves (`subject_bound`): cancel the approval instead. Once that approval expired unanswered, close the wait `withdrawn` with a reason.",
        "The act-on-yes commitment closes by itself only when you consume the approval (`approval_consume`). If you acted without consuming it, close it `kept` with evidence.",
      ],
    },
    followup_test_channel: {
      effect: "write",
      examples: [
        {
          label: "Prove that \"yes\" opens an act-on-yes commitment",
          args: { action: "open", title: "act-on-yes proof" },
          outcome: "A test card arrives as a message in your session; answer it with `{ action: \"answer\", approvalId, option: \"approve\" }`, then read `commitments` in `{ action: \"status\" }`.",
        },
        {
          label: "Prove a snooze",
          args: { action: "answer", approvalId: "apr_0123456789abcdef0123", option: "snooze:tomorrow" },
          outcome: "`result.applied: \"snooze\"` with the new date; `status` shows `snoozedUntil`.",
        },
      ],
      returns: "`open`: the card (`approvalId`, `waitId`, `delivered`). `answer`: `result` (`applied`, or `ok: false` with a reason) and the card. `status`: the card, its wait, its snooze date and its act-on-yes commitments.",
      pitfalls: [
        "It exists to test the mechanics: nothing real depends on a test card and it is never shown to a human.",
        "Only the session that opened a card may answer it; a real approval is refused `not_test_card`.",
        "Off unless the operator set `followups.testChannel.enabled`: the tool then answers `test_channel_disabled`.",
        "The act-on-yes commitment of a test card is due after `followups.testChannel.actOnYesMs` (2 min by default), not 24 h; it needs an owning agent identity, yours or the `owner` you named when you carry none.",
      ],
    },
    followup_redate: {
      effect: "write",
      examples: [
        {
          label: "Push the date two days",
          args: { id: "fu_0123456789abcdef0123", dueIn: "P2D", reason: "The upstream release slipped." },
          outcome: "The record with the new `due` and `redates` incremented over its lineage.",
        },
      ],
      returns: "The updated record with `redates` (the lineage count).",
      pitfalls: [
        "Bounded to 2 re-dates per lineage; the next one is refused (`redate_limit`) even after a restart or from another session.",
        "The new date must be in the future.",
      ],
    },
  },
})
