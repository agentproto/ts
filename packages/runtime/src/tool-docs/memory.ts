import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `memory/tools.ts` (every tool claim, write policy),
 * `memory/recall-tool.ts` and `memory/owner-recall.ts` (recall), the
 * `@agentproto/memory` package (`files-store.ts` for the store behaviour,
 * `validate.ts` for item validation, `lifecycle.ts` for "in force"),
 * `tool-profiles.ts` (profiles).
 */
export const memoryToolDoc = defineToolFamilyDoc({
  family: "memory",
  title: "Durable memory (AIP-72)",
  summary:
    "Search, list, read and write the daemon's durable memory store: small typed items with a lifecycle, proposed by anyone and committed by an operator or supervisor.",
  whenToUse: [
    "Check what is already remembered about a user, a project, a preference or a reference before acting or before writing.",
    "Record a fact, a correction or a pointer that a later session should find.",
    "Replace an outdated item, retire one that no longer holds, or clear a proposal nobody will commit.",
  ],
  workflow: [
    "Call `memory_search` with a few words. Each hit carries `id`, `slug`, `title` and a `snippet`; only in-force items are searched.",
    "To change an existing item, call `memory_read` with its `id` and keep the `revision` it returns.",
    "Write with `memory_write` (default mode `propose`): the answer carries a `proposalId`. A caller allowed to commit sets `mode: \"commit\"` and, for an existing item, `ifRevision`.",
    "An operator or supervisor reviews pending proposals with `memory_list` (`proposals: true`, `full: true`) and promotes one with `memory_write` (`mode: \"commit\"`, `fromProposal`), or drops it with `memory_dismiss`.",
    "To replace or retire a committed item, call `memory_supersede` (new item takes over) or `memory_archive` (no replacement), each with the old item's `ifRevision`.",
  ],
  cliCommands: [],
  seeAlso: ["ap-memory", "permissions", "ap-tasks"],
  tools: {
    memory_recall: {
      effect: "read",
      examples: [
        {
          label: "Before answering the owner",
          args: { moment: "owner-turn", text: "Can we move the deadline to Friday?" },
          outcome:
            "Returns `{ moment, block, items, omitted, tooLarge, skipped }`. `block` is the text to keep in mind, or `null` when nothing applies.",
        },
      ],
      returns:
        "`block` (at most 2,048 bytes and 12 lines), `items` (ids it holds), `omitted` (selected items that did not fit), `tooLarge` (ids of items too large to enter a block of their own beside the count line for one omitted item; such an item can still be in `items` when nothing else is omitted), `skipped` (`{ id, reason }`: items whose `recall` is not in effect: `not_feedback`, `untrusted`, `invalid_recall`).",
      pitfalls: [
        "Only `feedback` items with a `recall` field and `evidence.trust: \"owner\"` that list the moment are shown, after scope; a `match` pattern must hit the text.",
        "It checks nothing and holds nothing back: an `outgoing` call only shows items, and every item with a `check` is left out, whatever its mode, since no check runs here (it is shown at its other moments).",
        "`text` is at most 10,000 code points; a longer one is refused, never cut.",
        "Each call that returns items appends one `served` line per item to `recall/journal.jsonl` at the store root: ids, times, moment and session, never any text.",
        "A session whose agent sets `memory.enabled: false` gets no block.",
      ],
      aip: [72],
    },
    memory_search: {
      effect: "read",
      examples: [
        {
          label: "Find feedback items about a topic",
          args: { query: "commit message style", type: "feedback", limit: 5 },
          outcome:
            "Returns `{ hits }`, best match first; each hit has `source: \"memory\"`, `id`, `slug`, `title`, `snippet` and a `score`.",
        },
      ],
      returns:
        "`hits[].id` (pass it to `memory_read`), `hits[].slug`, `hits[].title`, `hits[].snippet`. A hit with `source: \"knowledge\"` has no `id`; it carries a `ref` instead.",
      pitfalls: [
        "The query is split on spaces and matches items that contain ANY term (title weighs most, then description, then body), so a long sentence returns loose matches; a few distinctive words rank better.",
        "Only items in force are searched: a superseded, archived or expired item, and any pending proposal, never appears. Use `memory_list` with `status` or `proposals` to see those.",
        "`limit` is 1 to 100 (default 20). Results are limited to what the calling session's node scope can see.",
      ],
    },
    memory_list: {
      effect: "read",
      examples: [
        {
          label: "List in-force items tagged for one project",
          args: { tags: ["project:acme"], limit: 20 },
          outcome:
            "Returns `{ items, total, nextCursor? }`, newest first; each row has `id`, `type`, `slug`, `title`, `status`, `tags`, `updated_at`, `revision`.",
        },
        {
          label: "Review pending proposals with their bodies",
          args: { proposals: true, full: true },
          outcome:
            "Returns whole proposal records (`item` with its body, `revision`, `proposalId`). Nothing in force is listed.",
        },
        {
          label: "List retired items",
          args: { status: ["superseded", "archived"] },
          outcome: "Returns the compact rows of items that are no longer in force; giving `status` turns the in-force default off.",
        },
      ],
      returns:
        "Compact rows: `id`, `slug`, `revision`, `status`. On a proposal row, `proposalId` is what `memory_write` (`fromProposal`) and `memory_dismiss` take.",
      pitfalls: [
        "Without `limit` or `cursor` the answer is `{ items }` capped at 50 rows with `partial: true` and a `nextCursor` when there are more; `limit` goes up to 200.",
        "`inForce` also drops an item whose `lifetime` is `until` a past time, not only superseded or archived ones.",
        "Rows are compact by default and carry no body; pass `full: true` to get whole records.",
        "`stats: true` adds each item's recall counts (`served`, `fired`, `reminded`, `lastRemindedAt`); proposals have none. If the journal cannot be read there is no `stats`; `statsUnavailable` says why.",
      ],
    },
    memory_read: {
      effect: "read",
      examples: [
        {
          label: "Read one item before changing it",
          args: { id: "mem_qc8f407g" },
          outcome: "Returns `{ revision, item }`, the item with its `body`.",
        },
      ],
      returns:
        "`revision` (the compare-and-set token for `memory_write`, `memory_supersede` and `memory_archive`) and `item`.",
      pitfalls: [
        "Reads an item by `id`, in force or not (a superseded or archived item is still readable); a proposal is not an item: read proposals through `memory_list` with `proposals: true`.",
        "An id outside the caller's node scope is `not_found`, the same as an id that does not exist.",
        "`stats: true` adds the item's recall counts (`served`, `fired`, `reminded`, `lastRemindedAt`). If the journal cannot be read there is no `stats`; `statsUnavailable` says why.",
      ],
    },
    memory_write: {
      effect: "write",
      examples: [
        {
          label: "Propose a new item (any caller)",
          args: {
            item: {
              schema: "memory/v1",
              slug: "prefers-squash-merges",
              kind: "feedback",
              type: "feedback",
              polarity: "do",
              title: "Prefers squash merges",
              updated_at: "2026-12-01T09:00:00Z",
              tags: ["project:acme"],
              body: "Squash merge pull requests. Why: the history stays one commit per change.",
            },
          },
          outcome:
            "Returns `{ mode: \"propose\", proposalId, revision }`. The proposal is not in force and no `id` exists yet.",
        },
        {
          label: "Commit a new item directly (operator or supervisor)",
          args: {
            mode: "commit",
            item: {
              schema: "memory/v1",
              slug: "release-owner",
              kind: "reference",
              title: "Release owner",
              updated_at: "2026-12-01T09:00:00Z",
              body: "Releases are cut by the platform team.",
            },
          },
          outcome: "Returns `{ mode: \"commit\", id, revision }`; the store assigns an `id` like `mem_qc8f407g` when none is given.",
        },
        {
          label: "Promote a proposal",
          args: {
            mode: "commit",
            fromProposal: "0f3a9c5e7b1d4a6c8e2f4b6d8a0c2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a1b3c5d",
            item: {
              schema: "memory/v1",
              slug: "prefers-squash-merges",
              kind: "feedback",
              type: "feedback",
              polarity: "do",
              title: "Prefers squash merges",
              updated_at: "2026-12-01T09:00:00Z",
              body: "Squash merge pull requests. Why: the history stays one commit per change.",
            },
          },
          outcome: "Writes the item and drops the proposal; returns `{ mode: \"commit\", id, revision }`.",
        },
        {
          label: "Change an existing item",
          args: {
            mode: "commit",
            ifRevision: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            item: {
              id: "mem_qc8f407g",
              schema: "memory/v1",
              slug: "release-owner",
              kind: "reference",
              title: "Release owner",
              updated_at: "2026-12-01T09:00:00Z",
              body: "Releases are cut by the platform team, on Tuesdays.",
            },
          },
          outcome: "Returns the new `revision`; a stale `ifRevision` is a `conflict` error carrying `actualRevision`.",
        },
      ],
      returns:
        "`proposalId` (propose) or `id` (commit), and `revision`. Errors are structured: `commit_not_allowed`, `memory_disabled`, `conflict`, `slug_taken`, `validation` (names the offending `field`), `not_found`.",
      pitfalls: [
        "`item` is validated by the store: a commit needs `schema` (`memory/v1`), `slug` (kebab-case, 2 to 96 characters), `kind` (one of `user`, `feedback`, `project`, `reference`), `title` and `updated_at`; unknown fields are rejected, empty strings are refused (omit the field), and `polarity` is only allowed on a `feedback` item. Put scope anchors such as `project:acme` in `tags`.",
        "Two active items cannot share a `slug` (`slug_taken` names the holder); change the existing item or supersede it instead of writing a second one. A commit that creates a new item must not carry `ifRevision`; a commit that changes an existing `id` must. Writing an item whose content equals the stored one is a no-op, and a commit cannot change `status`: retire through `memory_supersede` or `memory_archive`.",
        "Proposing the same content twice yields the same `proposalId`. `fromProposal` only applies to a commit and must name a pending proposal visible to the caller. A session whose agent sets `memory.enabled: false` writes nothing, not even a proposal (`memory_disabled`); it can still read.",
        "`recall` (feedback items only) puts an item back in front of the model. A commit needs a valid `recall` and `evidence.trust: \"owner\"`, written in the commit call itself; a proposal may carry `recall`, with no effect. A stored item with `recall`, or a new one with `recall` and trust `owner`, is committed, superseded or archived (accepting a proposal included) only by the operator calling directly (`owner_recall` otherwise): no session, supervisor included, and no scheduled, workflow or app call. \"Operator\" means a call with no session id, which is not authentication: a local process can leave its id out.",
      ],
      humanGate: {
        when: "when `mode` is `commit` and the caller is a session below the supervisor role, or has no recorded role",
        action:
          "The operator (a call with no session, as the human at the CLI or an operator connection) or a supervisor session commits it: it reviews the proposal with `memory_list` (`proposals: true`, `full: true`) and calls `memory_write` with `mode: \"commit\"` and `fromProposal`. Until then the proposal is not in force and `memory_search` does not find it.",
      },
      aip: [72],
    },
    memory_supersede: {
      effect: "write",
      examples: [
        {
          label: "Replace an outdated item",
          args: {
            id: "mem_qc8f407g",
            ifRevision: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            next: {
              schema: "memory/v1",
              slug: "release-owner",
              kind: "reference",
              title: "Release owner",
              updated_at: "2026-12-01T09:00:00Z",
              body: "Releases are now cut by the delivery team.",
            },
          },
          outcome:
            "Returns `{ old: { id, status: \"superseded\", revision }, next: { id, revision } }`. The old item stays readable.",
        },
      ],
      returns: "`next.id` (the item now in force) and `old.status`.",
      pitfalls: [
        "The new item is committed first and the old one retired second, so `next` may reuse the old item's `slug`; it must not carry the old `id` (omit `id` to get a fresh one).",
        "Only an `active` item can be superseded; a superseded or archived one is an `invalid_transition` error.",
        "The new item inherits the old item's node and owner anchors when it names none.",
        "Operator or supervisor only: any other session gets `commit_not_allowed`; propose the replacement with `memory_write` instead.",
      ],
      aip: [72],
    },
    memory_archive: {
      effect: "write",
      examples: [
        {
          label: "Retire an item with no replacement",
          args: {
            id: "mem_qc8f407g",
            ifRevision: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          },
          outcome: "Returns `{ id, status: \"archived\", revision }`; the item stays readable but is no longer in force.",
        },
      ],
      returns: "`status` (`archived`) and the new `revision`.",
      pitfalls: [
        "Archiving an already archived item returns it unchanged; archiving a superseded one is an `invalid_transition` error.",
        "Nothing is ever deleted: an archived or superseded item stays on disk and readable by id.",
        "Operator or supervisor only (`commit_not_allowed` otherwise).",
      ],
      aip: [72],
    },
    memory_dismiss: {
      effect: "write",
      examples: [
        {
          label: "Drop a proposal that will not be committed",
          args: { proposalId: "0f3a9c5e7b1d4a6c8e2f4b6d8a0c2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a1b3c5d" },
          outcome: "Returns `{ proposalId, dismissed: true }`. Nothing in force changes.",
        },
      ],
      returns: "`dismissed: true`; an unknown or already committed `proposalId` is a `not_found` error.",
      pitfalls: [
        "A proposal is deleted for good (unlike items, which are only marked); dismiss only what you have read through `memory_list`.",
        "Operator or supervisor only (`commit_not_allowed` otherwise).",
      ],
      aip: [72],
    },
  },
})
