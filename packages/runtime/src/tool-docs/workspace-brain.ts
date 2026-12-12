import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `memory/brain-tools.ts` (every tool, scope rule, limits),
 * `docs/cli/verbs/brain.md` (CLI).
 */
export const workspaceBrainToolDoc = defineToolFamilyDoc({
  family: "workspace-brain",
  title: "Workspace brain: search what a workspace's sessions did",
  summary: "Keyword-search the ingested transcripts of a workspace, check how current that index is, and backfill or repair it.",
  whenToUse: [
    "Recall a decision, an API or a file a past session touched, without knowing which session.",
    "Check whether the index is up to date before trusting an empty answer.",
  ],
  workflow: [
    "`workspace_brain_status` first: a high `pending` or `staleSources` means answers may be incomplete.",
    "`workspace_brain_query` with a `query`; hits carry the source session id in `metadata.sessionId` and the matching `text`.",
    "`workspace_brain_ingest` to backfill pending sessions, re-ingest one session, or refresh stale sources.",
  ],
  cliCommands: [
    {
      verb: "brain",
      command: "agentproto brain query \"flaky test\" --workspace demo-app --topk 5 --json",
      note: "Same as `workspace_brain_query`; `--workspace all` searches every workspace. Status and ingest have no CLI verb.",
    },
  ],
  seeAlso: ["conversation", "memory"],
  tools: {
    workspace_brain_query: {
      effect: "read",
      examples: [
        { label: "Search the calling session's workspace", args: { query: "worktree gc decision", topK: 5 }, outcome: "Returns `{ workspace, hits }` ranked by BM25, each with `sourceId`, `chunkId`, `text` (the snippet), `score` and `metadata.sessionId`." },
        { label: "Another workspace", args: { query: "flaky test", workspace: "demo-app" }, outcome: "Same, against that workspace's brain." },
      ],
      returns: "`hits[]` (`text` is the snippet; `metadata.sessionId` is the source session; also `sourceId`, `chunkId`, `score`).",
      pitfalls: [
        "Keyword (BM25) search, not semantic. `topK` is 1 to 50, default 10.",
        "An unregistered `workspace` slug falls back to `default` instead of failing.",
        "A caller confined to a node of a tree only sees hits from sessions visible to that node; a caller that cannot be identified is refused.",
      ],
    },
    workspace_brain_status: {
      effect: "read",
      examples: [{ label: "Index freshness", args: {}, outcome: "Returns indexed and pending session counts, skipped (unavailable) ones, `staleSources`, total bytes and whether it is query-ready." }],
      returns: "`staleSources`, pending and skipped counts.",
      pitfalls: ["`staleSources` are indexed under an older chunking version: a chunking fix does not apply to old data until they are re-ingested."],
    },
    workspace_brain_ingest: {
      effect: "write",
      examples: [
        { label: "Backfill every pending session", args: {}, outcome: "Ingests the known-but-unindexed sessions of the workspace." },
        { label: "Re-ingest one session", args: { sessionId: "<session-id>", reindex: true }, outcome: "Forces a re-ingest from its current transcript, retrying one skipped as unavailable too." },
        { label: "Refresh stale sources", args: { reindexStale: true }, outcome: "Also re-ingests indexed sessions behind the current pipeline version." },
      ],
      returns: "Counts of ingested and skipped sessions and `staleSources`.",
      pitfalls: ["The daemon already ingests on session exit: use this for backfill or repair. `reindexStale` applies only without a session ref."],
    },
  },
})
