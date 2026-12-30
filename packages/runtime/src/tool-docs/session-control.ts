import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (every tool). The queue tools sit on the
 * prompt FIFO of a live session; the rest are small corrections on one row.
 */
export const sessionControlToolDoc = defineToolFamilyDoc({
  family: "session-control",
  title: "Session control: queue, name, pin, flag, role",
  summary:
    "Manage a live session's prompt queue, rename or pin sessions, correct its awaiting-input flag, reload its role file, and run a slash command on yourself.",
  whenToUse: [
    "Prompts are waiting behind a long turn and you want one to run first, run now, or never.",
    "Give a session a readable name, or pin the ones that matter to the top of the list.",
    "The daemon misread whether a session is waiting for an answer, or its AGENT.md changed while it runs.",
    "Compact or switch the model of your own session at the end of your turn.",
  ],
  workflow: [
    "`session_queue_list` shows queued prompts with their `queueId` and `position`.",
    "Then `session_queue_promote` (front of the line), `session_queue_deliver` (interrupt and run now) or `session_queue_drop` (cancel) with that `queueId`.",
    "`session_rename`, `session_set_pinned` and `session_reorder_pinned` only change display state.",
  ],
  cliCommands: [
    {
      verb: "sessions",
      command: "agentproto sessions queue <id-or-name> --deliver <n>",
      note: "CLI view of the same queue; `--force <n>` promotes an item.",
    },
    {
      verb: "sessions",
      command: "agentproto sessions pin <id-or-name>",
      note: "Same as `session_set_pinned` with `pinned: true`; `unpin` clears it.",
    },
  ],
  seeAlso: ["session-lifecycle", "ap-lifecycle", "session-observe", "ap-spawn-agent"],
  tools: {
    session_queue_list: {
      effect: "read",
      examples: [
        {
          label: "What is waiting behind the current turn",
          args: { sessionId: "sess_abc123" },
          outcome: "Items with `queueId`, `position` (0 is next), `origin` (user, agent or child), a short `preview` and the full `text` for editing.",
        },
        {
          label: "With queue times",
          args: { sessionId: "sess_abc123", full: true },
          outcome: "Adds `queuedAt` to each item.",
        },
      ],
      returns: "`queueId` of each item, used by the three tools below.",
    },
    session_queue_promote: {
      effect: "write",
      examples: [
        {
          label: "Move a prompt to the front",
          args: { sessionId: "sess_abc123", queueId: "q_example" },
          outcome: "The item becomes position 0; the running turn is not touched.",
        },
      ],
      returns: "The updated queue position.",
      pitfalls: ["It does not interrupt anything: use `session_queue_deliver` for \"now\"."],
    },
    session_queue_deliver: {
      effect: "write",
      examples: [
        {
          label: "Run this prompt now",
          args: { sessionId: "sess_abc123", queueId: "q_example" },
          outcome: "The current turn is interrupted and the item becomes the new turn; the rest of the queue drains in order afterwards.",
        },
        {
          label: "Send several waiting prompts at once",
          args: { sessionId: "sess_abc123", queueIds: ["q_first", "q_second"] },
          outcome: "At most one interrupt, then one turn with both, in queue order, each keeping its sender and attachments.",
        },
      ],
      returns: "Delivery result (with `queueIds`: `delivered`, `remaining` with a reason, `gone`, `interrupted`). During compaction or a reserved dispatch, delivery returns an error and the item stays queued.",
      pitfalls: ["The agent is told by a one-line notice that its turn was cut short to deliver this prompt: it loses the in-flight work of that turn."],
    },
    session_queue_drop: {
      effect: "write",
      examples: [
        {
          label: "Cancel a queued prompt",
          args: { sessionId: "sess_abc123", queueId: "q_example" },
          outcome: "`removed: true`; the prompt is never delivered.",
        },
      ],
      returns: "`removed`.",
      pitfalls: ["Idempotent: an unknown session or an item already gone reports `removed: false`, not an error."],
    },
    session_rename: {
      effect: "write",
      examples: [
        {
          label: "Name a session",
          args: { sessionId: "sess_abc123", label: "docs lot" },
          outcome: "The label shown in the tree and tab is updated.",
        },
        {
          label: "Clear the label",
          args: { sessionId: "sess_abc123", label: "" },
          outcome: "Reverts to the derived title.",
        },
        {
          label: "Change the addressable slug",
          args: { sessionId: "sess_abc123", newSlug: "docs-lot" },
          outcome: "The session now also resolves as `docs-lot`; a slug another session already holds, live or stopped, is refused with `slug_taken`.",
        },
      ],
      returns: "The updated descriptor.",
      pitfalls: [
        "`label` outranks `title` in the display chain, so write `label` to be sure a rename shows. An omitted field is left untouched; an empty string clears it. The running agent is not affected.",
        "`newSlug` is the new handle; `slug` (like `sessionId` and `idOrName`) still only addresses the target. It is slugified, never renamed to `-2` on a clash (any other holder refuses it, a stopped session keeps its slug), and cannot be cleared.",
      ],
    },
    session_set_pinned: {
      effect: "write",
      examples: [
        {
          label: "Pin a supervisor",
          args: { sessionId: "sess_abc123", pinned: true },
          outcome: "It sorts to the top of the list and is never stopped by the idle reaper.",
        },
      ],
      returns: "The updated descriptor.",
      pitfalls: ["Pinned means never reaped but does not set `keepAlive`."],
    },
    session_reorder_pinned: {
      effect: "write",
      examples: [
        {
          label: "Put one pinned session first",
          args: { ids: ["sess_def456", "sess_abc123"] },
          outcome: "The listed sessions take positions 0 and 1; other pinned sessions follow in their old order.",
        },
      ],
      returns: "The new order.",
      pitfalls: ["Every id must exist and be pinned, or the call fails."],
    },
    session_flag_status: {
      effect: "write",
      examples: [
        {
          label: "Mark a session as waiting for a decision",
          args: { sessionId: "sess_abc123", awaitingInput: true, question: "Which branch should I rebase onto?", reason: "The agent asked in prose, heuristic missed it" },
          outcome: "The session reads as awaiting input with that question; a `session:awaiting-input-flagged` event is emitted.",
        },
        {
          label: "Clear a false positive",
          args: { sessionId: "sess_abc123", awaitingInput: false, reason: "Session is working, not waiting" },
          outcome: "Clears the flag and any attached question.",
        },
      ],
      returns: "The updated flag state.",
      pitfalls: [
        "`reason` is required and only goes into the audit event.",
        "`question` with `awaitingInput: false` is a validation error. Live sessions only.",
        "The override is cleared on the session's next prompt or turn start.",
      ],
    },
    session_role_refresh: {
      effect: "write",
      examples: [
        {
          label: "See what would change",
          args: { sessionId: "sess_abc123", dryRun: true },
          outcome: "Reports `roleChanged` and `toolsChanged` without pushing or recording anything.",
        },
        {
          label: "Apply a changed role",
          args: { sessionId: "sess_abc123" },
          outcome: "The new role text is steered into the live session.",
        },
      ],
      returns: "`roleChanged`, `toolsChanged`, and `operatorStale` when `operatorDigest` was given.",
      pitfalls: [
        "A changed tool list is only reported, never applied: it needs `session_restart`.",
        "A session not spawned from an agent manifest fails with `not_manifest_spawned`.",
      ],
      aip: [42],
    },
    session_role_watch: {
      effect: "write",
      examples: [
        {
          label: "Refresh automatically on every AGENT.md edit",
          args: { sessionId: "sess_abc123", enabled: true },
          outcome: "A debounced file watch calls the same refresh on each change.",
        },
      ],
      returns: "Whether a watch is now active.",
      pitfalls: ["In memory only: a daemon restart drops it. Returns false for a session that is not manifest-spawned."],
      aip: [42],
    },
    session_command_self: {
      effect: "write",
      examples: [
        {
          label: "Compact yourself when the turn ends",
          args: { command: "compact" },
          outcome: "The command is queued on your own prompt queue and runs after your current turn.",
        },
        {
          label: "Switch your model",
          args: { command: "model", args: "example-model" },
          outcome: "Queued as `/model example-model`.",
        },
      ],
      returns: "Confirmation that it is queued, or a refusal listing the allowed commands.",
      pitfalls: [
        "Only commands the harness manifest allows for self-use and that `session_commands` currently lists are accepted.",
        "A session whose policy sets `compactRequiresOperator` cannot compact itself.",
      ],
    },
  },
})
