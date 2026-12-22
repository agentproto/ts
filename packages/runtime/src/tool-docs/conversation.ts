import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `conversation-read.ts`, `conversation-export.ts`,
 * `conversation-locate-tool.ts`, `session-tools.ts` (transcript_search,
 * transcript_read: bounds and result shape), `docs/cli/verbs/conversation.md`.
 */
export const conversationToolDoc = defineToolFamilyDoc({
  family: "conversation",
  title: "Conversations and transcripts: read what a session said",
  summary:
    "Read a session's native conversation, find which session owns a transcript file, copy a transcript into another harness's store, and search or excerpt a session and its predecessors.",
  whenToUse: [
    "Recover what was said before a restart or a continue-fresh.",
    "Find the session behind a transcript file, or the transcript behind a forgotten session.",
    "Resume a daemon session's conversation in the native CLI of a harness.",
  ],
  workflow: [
    "To find a fact: `transcript_search` with a `query`, then `transcript_read` with a `since` cursor for context around it.",
    "To follow an agent across restarts and takeovers: `transcript_read` with its `label`, `fromTime` (such as `72h`) and the returned `nextCursor`.",
    "To read the whole native conversation: `conversation_read` (paged with `lastN` and `cursor`).",
    "With only a session id or a file path: `conversation_locate` returns the owner and the native file.",
    "To continue elsewhere: `conversation_export` writes a copy and returns the resume command.",
  ],
  cliCommands: [
    {
      verb: "conversation",
      command: "agentproto conversation locate sess_ab12cd34 --json",
      note: "Same as `conversation_locate`; it also accepts a native transcript path.",
    },
  ],
  seeAlso: ["workspace-brain", "agent"],
  tools: {
    transcript_search: {
      effect: "read",
      examples: [
        {
          label: "Find a decision made before a restart",
          args: { sessionId: "<session-id>", query: "retry budget", maxResults: 5 },
          outcome: "Returns `{ sessionId, query, chain, hits, truncated }`: dated excerpts, one bounded snippet per hit, across the session and its predecessors.",
        },
      ],
      returns: "`hits[]` (excerpt with its session and date), `chain` (the lineage walked), `truncated`.",
      pitfalls: [
        "Case-insensitive substring match, not semantic. Defaults: 10 hits (max 50), 600 characters per excerpt (80 to 4000), 20000 characters in total (200 to 100000).",
        "The chain follows `resumedFrom`, `continuedFrom` and `succeeds` links; a session with no such link searches only itself.",
        "Give `sessionId`, `idOrName` or `slug`; none is an error.",
      ],
    },
    transcript_read: {
      effect: "read",
      examples: [
        { label: "The latest excerpts", args: { sessionId: "<session-id>", maxRecords: 10 }, outcome: "Returns `{ sessionId, chain, excerpts, truncated }`." },
        { label: "A labelled agent's conversation over three days", args: { label: "my-agent", fromTime: "72h", roles: ["user", "assistant"], maxRecords: 20 }, outcome: "Returns `{ label, sessions, turns, nextCursor, hasMore }`: user prompts and final answers of every session that carried the label, oldest first." },
        { label: "Carry on from where the last read stopped", args: { label: "my-agent", cursor: "<nextCursor>" }, outcome: "Only the turns after that point, including those of a session that took the label over." },
        { label: "Only what matches, after a cursor", args: { sessionId: "<session-id>", query: "migration", since: 120 }, outcome: "Excerpts containing `migration` from records past sequence 120 of the target's own transcript." },
      ],
      returns: "`excerpts[]` with sequence numbers to reuse as `since`; in conversation mode `turns[]` (sessionId, seq, ts, role, text, label, harness, `source` on a user prompt, `open: true` on a running turn), `sessions`, `nextCursor`, `hasMore`.",
      pitfalls: [
        "Bounded: 10 excerpts by default (max 50), 600 characters each (80 to 4000), 20000 total. Never a whole transcript: use `conversation_read` for that.",
        "`since` applies only to the target session's own file; predecessors are read from their start. It is a sequence number: the time filter is `fromTime` / `untilTime` (ISO date or an age such as `72h`).",
        "Conversation mode starts with `label`, `fromTime`, `untilTime`, `roles` or `cursor`. It reads the daemon's own events.jsonl for every session that carried the exact label, live, ended or cold, in start order. User turns are the raw prompt (`source` tells a human from an agent or scheduled one); assistant turns are the final answer only (text after the last tool call), never tool calls, thoughts or notices.",
        "Identity is (sessionId, seq) and is stable. A turn still running comes back with `open: true`; `nextCursor` stays before it, so the next read returns it finished under the same identity. A read never goes past an open turn.",
        "Conversation mode keeps the caps: text is cut at `excerptChars` (`textLength` and `truncated` say so), `maxRecords` and `totalChars` bound the page, and `nextCursor` resumes right after the last turn returned. A scoped child only sees sessions of its own subtree. Full untruncated turns: `GET /transcripts/turns`.",
      ],
    },
    conversation_read: {
      effect: "read",
      examples: [
        { label: "Last 20 messages as markdown", args: { sessionId: "<session-id>", lastN: 20 }, outcome: "Returns the rendered conversation with a `window` including `nextCursor`." },
        { label: "Page forward as JSON", args: { sessionId: "<session-id>", format: "json", cursor: 40 }, outcome: "Starts at message index 40." },
      ],
      returns: "The rendered conversation and `window.nextCursor`; or `{ conversation: null, reason }`, or a candidate list.",
      pitfalls: [
        "A session with no underlying conversation (a bash or vim terminal) returns `conversation: null`: a normal outcome, not an error.",
        "When discovery finds several candidate conversations it returns the list instead of guessing.",
        "Read-only: it never spawns, resumes or writes.",
      ],
    },
    conversation_locate: {
      effect: "read",
      examples: [
        { label: "Session to transcript", args: { target: "sess_ab12cd34" }, outcome: "Returns `{ found: true, workspace, record, matchedBy: \"sessionId\" }`." },
        { label: "Transcript file to session", args: { target: "/path/to/native/conversation.jsonl" }, outcome: "Returns the owner session; `matchedSubagentPath` is set when the file was a subagent transcript." },
      ],
      returns: "`found`, `record`, `workspace`, or `reason` when nothing matched.",
      pitfalls: ["Not found is `{ found: false, reason }`, not an error. Useful after `session_gc` with `forget`, when the session is gone but its transcript is not."],
    },
    conversation_export: {
      effect: "write",
      examples: [
        { label: "Make a Claude Code resumable copy", args: { sessionId: "<session-id>", target: "claude-code" }, outcome: "Writes a copy into the native store and returns the conversation id, the written path and the `claude --resume <uuid>` command." },
        { label: "Scope it to another directory", args: { sessionId: "<session-id>", target: "claude-code", cwd: "/path/to/repo" }, outcome: "The copy lands under the project slug of that directory." },
      ],
      returns: "Conversation id, written path, resume command.",
      pitfalls: ["It writes a copy into the harness's own store under the user's home; the daemon session is never modified and nothing is resumed for you. Only `claude-code` is supported."],
    },
  },
})
