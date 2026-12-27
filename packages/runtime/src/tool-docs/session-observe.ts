import { OPENCODE_VERIFIED_KEYS } from "../approvals/harness-translate/opencode.js"
import { defineToolFamilyDoc } from "./types.js"

/** The eight verified names, from the translator's own list: "`a`, `b` and `c`". */
const OPENCODE_NAMES = `${OPENCODE_VERIFIED_KEYS.slice(0, -1).map(k => `\`${k}\``).join(", ")} and \`${OPENCODE_VERIFIED_KEYS[OPENCODE_VERIFIED_KEYS.length - 1]}\``

/**
 * Sources: `session-tools.ts` (every tool), `summarize-session-tool.ts`,
 * `sessions/report-service.ts`, `sessions/labels.ts`, `sessions/evidence.ts`,
 * `docs/cli/verbs/sessions.md` (CLI).
 */
export const sessionObserveToolDoc = defineToolFamilyDoc({
  family: "session-observe",
  title: "Session observation: find, read, measure",
  summary:
    "Find sessions, read where one stopped and what it said, and measure context, usage, resources and the session tree, without changing anything.",
  whenToUse: [
    "Find a session you remember (by label, id prefix or directory) and see where it stopped.",
    "Read a session's real conversation, its cost and tokens, or how full its context is.",
    "See what the fleet is doing: resource use per session, the spawn tree, or a report over the last hours.",
    "Check what one session can do right now: slash commands, modes, mounted MCP servers, running background tasks.",
  ],
  workflow: [
    "`session_search` (a remembered word) or `session_list` (filters such as `onlyAlive`, `rootOnly`, `updatedSince`) returns compact rows with the session `id`.",
    "`session_recap` with that id shows the last prompts and the final answer; `session_transcript` returns the whole conversation.",
    "`session_usage`, `session_context_status` and `session_stats` answer cost, context and machine load; `session_tree` shows who spawned whom.",
    "Next step on a dead session is in `session-lifecycle` (restart, continue fresh).",
  ],
  cliCommands: [
    {
      verb: "sessions",
      command: "agentproto sessions --q checkout --exclude-noise --limit 10",
      note: "Same as `session_list` with `q`, `excludeNoise` and `limit`.",
    },
    {
      verb: "sessions",
      command: "agentproto sessions --stats",
      note: "Same as `session_stats`; `--stats=full` is `detail: \"full\"`.",
    },
    {
      verb: "sessions",
      command: "agentproto sessions report --since 12h --topN 5",
      note: "Same as `sessions_report`.",
    },
    {
      verb: "sessions",
      command: "agentproto sessions export <id-or-name> --json",
      note: "Same read path as `session_transcript`.",
    },
  ],
  seeAlso: ["session-lifecycle", "ap-lifecycle", "session-follows", "session-control", "ap-read-output"],
  tools: {
    session_list: {
      effect: "read",
      examples: [
        {
          label: "Live sessions that are not review or workflow noise",
          args: { onlyAlive: true, excludeNoise: true },
          outcome: "Compact rows, newest activity first, at most 50 per page; `partial` and `nextCursor` appear when more remain.",
        },
        {
          label: "Direct children of one session",
          args: { parentSessionId: "sess_abc123", limit: 20 },
          outcome: "Only that session's direct children.",
        },
        {
          label: "Read known sessions by id",
          args: { ids: ["sess_abc123", "sess_def456"], full: true },
          outcome: "Full descriptors for exactly those ids.",
        },
      ],
      returns: "Rows with `id`, label, status, cwd and times; the `id` goes to every other session tool. A session bound to an operator also carries `operator` and `operatorProved` (false when the launch did not prove it, or the row predates the proof). A session the daemon timed carries `speed` (tokens per second of generation, text and reasoning, plus `genShare`); it is also reachable through an explicit `fields` list. `nextCursor` pages through the rest.",
      pitfalls: [
        "Archived sessions and `command` rows are hidden unless `includeArchived` or `includeCommands` is set.",
        "Claude Desktop conversations (`kind: \"external\"`: the shared `claude-desktop` row and `cc:<id>` rows) are hidden unless `includeExternal: true` (or `kind: \"external\"`); they carry `externalHost`, `lastSeenAt` and, for `cc:<id>` rows, `desktop` = the title Claude Desktop shows, `cwd`, `repo`, `lastActivityAt` and a `lastMessage` snippet (newest rows only).",
        "`status` overrides `onlyAlive`.",
        "Narrow before reading: the default page is 50 rows.",
      ],
    },
    session_search: {
      effect: "read",
      examples: [
        {
          label: "Find a session by a word in its label or directory",
          args: { query: "checkout", limit: 10 },
          outcome: "Compact rows in the same shape as `session_list`; cold history is searched when no live session matches.",
        },
      ],
      returns: "Hits with `id`; pass it to `session_recap`.",
      pitfalls: [
        "`query` is a substring (or an id prefix); an empty query matches everything.",
        "Default `limit` is 20 (50 for `session_list`).",
        "Cold hits are terminal records flagged `cold: true`; a scoped orchestrator never sees them.",
      ],
    },
    session_recap: {
      effect: "read",
      examples: [
        {
          label: "Where did this session stop",
          args: { id: "sess_abc123", last: 5 },
          outcome: "The last 5 user prompts with timestamps, the final assistant text, and meta (status, model, adapter, cwd, parent, children, cost, queued prompts).",
        },
      ],
      returns: "Prompts, final text and meta; enough to decide between `session_restart` and `session_continue_fresh`.",
      pitfalls: ["Takes `id`, not `sessionId`. `last` is 1 to 50, default 8. Reads a bounded tail of the transcript, never the whole file."],
    },
    session_transcript: {
      effect: "read",
      examples: [
        {
          label: "The last 20 messages of a session",
          args: { sessionId: "sess_abc123", limit: 20 },
          outcome: "`messages` in chronological order, each with `role`, `text` and `toolCalls` where present.",
        },
      ],
      returns: "`messages`; empty when no transcript exists.",
      pitfalls: ["Omitting `limit` returns the whole conversation, which can be large."],
    },
    session_usage: {
      effect: "read",
      examples: [
        {
          label: "Cost and tokens of one session",
          args: { sessionId: "sess_abc123" },
          outcome: "Model, `costUsd` with its `source`, input and output tokens, reasoning inclusion and text tokens when known, context size, `turns`, `toolCalls`, `durationMs`, and a `speed` block of tokens per second when the daemon timed its turns; absent fields are omitted.",
        },
        {
          label: "Including everything it spawned",
          args: { sessionId: "sess_abc123", includeSubtree: true },
          outcome: "Returns `{ sessionId, self, subtree, children }` instead.",
        },
      ],
      returns: "`costUsd` and `source` (`adapter`, `computed`, `no-pricing` or `none`), plus cumulative wall time and matching token counters when measured, and a `speed` block dividing those tokens by that wall time.",
      pitfalls: [
        "A `no-pricing` source means the model is not in the catalog: cost is left out, not zero.",
        "A rate whose tokens or wall time was never measured is omitted from `speed` — read the coverage fields to see how much of the output they cover, and never read an absent rate as 0.",
        "`speed.textTokensPerSec` is an upper bound while tokens are attributed per turn: tool arguments are output tokens the text stream never shows.",
      ],
    },
    session_context_status: {
      effect: "read",
      examples: [
        {
          label: "How full is the context and what happens next",
          args: { sessionId: "sess_abc123" },
          outcome: "Current context percentage, the resolved policy thresholds and the next automatic action (warn, compact, continue-fresh or hard-stop), plus `autoCompactAtTokens`, `autoCompactAboveThreshold`, and `autoCompactDisabledReason` when auto-compaction is disabled (no compact command or native harness compaction).",
        },
      ],
      returns: "Percentage, next action, and auto-compact state; use it before `session_compact` or `session_continue_fresh`.",
    },
    session_stats: {
      effect: "read",
      examples: [
        {
          label: "Who is eating the machine",
          args: {},
          outcome: "Per live session RSS, %CPU, process count and top commands, sorted by RSS, plus `daemon`, `provisioning`, `orphans`, `totals` and `host` (load, memory).",
        },
        {
          label: "Every process, fresh sample",
          args: { detail: "full", fresh: true },
          outcome: "Adds pid, command, RSS, CPU and elapsed time per process.",
        },
      ],
      returns: "`totals` and per-session rows with the `label`, plus each session's measured `speed` when its descriptor carries timing counters.",
      pitfalls: ["Cached about 3 seconds; `fresh: true` samples again. `orphans` are only reported, never killed. A scoped caller sees only its own sessions."],
    },
    sessions_report: {
      effect: "read",
      examples: [
        {
          label: "The last 12 hours (default)",
          args: {},
          outcome: "Counts by harness and model, status and end reasons, durations, tokens, estimated cost, PRs opened, `topByCost`, `topByDuration`, active sessions and `keepAlive` agents.",
        },
        {
          label: "A week, top 10",
          args: { since: "7d", topN: 10 },
          outcome: "Same report over 7 days with 10 rows in each top list.",
        },
      ],
      returns: "The aggregate report; the top lists carry session ids.",
      pitfalls: ["`since` takes an ISO instant or an age such as `30m`, `12h`, `7d`, `2w`. The active-session and `keepAlive` lists ignore the window."],
    },
    session_tree: {
      effect: "read",
      examples: [
        {
          label: "The whole hierarchy of live sessions",
          args: { onlyAlive: true },
          outcome: "Nested `tree` of nodes (`id`, `label`, `status`, `depth`, `harness`, `parentSessionId`, `continuedFrom`, `isOrchestrator`) plus a `byOrigin` view.",
        },
        {
          label: "Ancestors of one node, two levels",
          args: { nodeId: "sess_abc123", direction: "ancestors", depth: 2 },
          outcome: "Returns `{ ancestors }`, nearest first.",
        },
      ],
      returns: "`tree` (and `byOrigin`), or the single slice named by `direction`.",
      pitfalls: [
        "`nodeId` and `direction` must be given together.",
        "Review and workflow roots are grouped under synthetic nodes with `synthetic: true` and an id starting `reviews:`: not a session, never prompt or kill them.",
        "A continue-fresh successor is a sibling of its source (`continuedFrom`), not a child.",
      ],
    },
    session_labels: {
      effect: "read",
      examples: [
        {
          label: "Display names for a set of ids",
          args: { ids: ["sess_abc123", "sess_def456"] },
          outcome: "One `{ id, label?, operatorLabel?, adapter?, state? }` per id, in input order; an unknown id gives `{ id }` alone.",
        },
      ],
      returns: "Labels only: the cheapest way to name ids you already have.",
      pitfalls: ["1 to 100 ids per call."],
    },
    summarize_session: {
      effect: "read",
      examples: [
        {
          label: "One-line status",
          args: { sessionId: "sess_abc123" },
          outcome: "A plain sentence plus a coarse state (to handle, working, waiting, finished), derived from the last meaningful output line and recency.",
        },
      ],
      returns: "A sentence and a state; heuristic, no model call.",
      pitfalls: ["Scans the last `lastN` lines (default 120). For the real conversation use `session_transcript`."],
    },
    session_capabilities: {
      effect: "read",
      examples: [
        {
          label: "What can this session do",
          args: { sessionId: "sess_abc123" },
          outcome: "Slash commands, modes and posture, model and effort, mounted MCP servers (name, transport, ref only), resolved skills, permission-hold state and the derived `interception`. For a Claude Code or OpenCode session the rules touch, `nativeLines` too: the lines its harness was given at its last start, who holds its questions, `onlyIfAsked` and `linesStale`.",
        },
      ],
      returns: "One object; credentials are never included. A session the rules touch also has `nativeLines`: the ask lines its harness was given, who holds its questions, `onlyIfAsked` (rules no line can make the harness ask about), `linesStale` (a sealed `notify` rule is given as an ask line too, so the daemon sees the call and writes its notice; one a harness cannot ask about, or a session that cannot send its questions to the daemon, is listed with `notify: true` or reason `notify_not_applied`, and leaves no notice then), and for OpenCode an `adapter` block.",
      pitfalls: [
        "`id` is an alias for `sessionId`. `interception` states a declared capability: nothing is installed by reading it.",
        "`nativeLines` is kept in memory and absent for a session not started since the daemon booted or that no rule touches. `onlyIfAsked` is the state at the last start; `linesStale` is read from the rules now and says a rule changed since (a tightening is not applied by the harness before its next start).",
        "OpenCode coverage (`nativeLines`). Lines are written by name for " + OPENCODE_NAMES + ", one line per tool: a rule on a command, a path or an address asks its whole tool (a wrapper such as `timeout` escapes an OpenCode pattern), and any other tool name, or a server's tools, asks every tool. A key the operator's own OpenCode `deny` holds is not written (`adapter.keptByOperatorDeny`): that `deny` stays, even when another config layer covers it with an `allow` (a deny left by one layer alone, or by the layers read as one list the way OpenCode does, holds the key; entries of the family and of `*` are folded in order, a simple value or a pattern `*` starting the list again). When the deny is only in one layer and a stronger layer does not apply it, the tool is NOT refused, our line is missing and OpenCode's own question is not asked: `adapter.notAskedLayerDeny` lists those keys and their rules show `onlyIfAsked` with reason `layer_deny_covered`. A line written only in an agent's own block shows in `adapter.onlyInAgentBlocks`, and `adapter` is given even when the operator's `permissionHold` holds everything. Two global OpenCode config files that both carry a permission for the tool leave an order that could not be established: no line is written and `adapter.limit` says so. When an OpenCode config file cannot be read as strict JSON (a comment or a trailing comma), NO line is written and `adapter.limit` says so, naming the file: its rules then apply only when OpenCode itself asks (`onlyIfAsked`, reason `config_unreadable`). OpenCode's own agents refuse some tools before any config (explore refuses everything but its allows, plan refuses `edit` outside its plan folder, summary and title refuse everything, general refuses `question`), and a general line of ours would soften that: the refusal is written back in the agent's own block after our lines (`adapter.restoredInAgents`; an exception stays a pattern), only when no layer of the operator allowed it. That list is a table measured on OpenCode 2.6.7: with another version, or one not pinned, a HOME that is not an absolute path or Windows, NO line is written and `adapter.limit` says so (the rules apply only when OpenCode asks). A markdown file named like a built-in agent that has a refusal to put back leaves NO line written (`adapter.limit`, `builtin-agent-overridden`, naming the files); one named like an agent with nothing to put back is just not written (`adapter.agentsNotWritten`), and the plan folder's exception is asked like every other write (`ask`), so a rule on `edit` or `write` plays there too. An agent the operator disabled is never brought back. With a markdown agent file present (any name), no question is released under `permissionHold` (`adapter.releaseHeldByMarkdownAgents`): its own questions are not read. `adapter.notRead` lists what is never read: agents defined as markdown files, and a tool or plugin that adds its own permissions. In a session started with `permissionHold`, a question that only our line raised (no layer of the OpenCode config asked for that tool before, and no rule speaks about the call, in the approvals rules, and no rule of the session's `hooks.json`, whatever its action, may apply to it: one is left out only when it surely does not, by another tool name (case apart, `Bash` and `bash` are `shell`, `edit` is `write`), a command that is read and does not match, or arguments that are read and do not match; an argument that cannot be read, such as a `pathGlob` or `argv` rule on a tool with no arguments, keeps the question) is released to the mode's usual answer and leaves no card; every other question stays held, and so does any question when the prior config could not be read, when the session's `hooks.json` cannot be read or its folder is not known, for `read`, for `*`, for an `execute`, and for a tool whose name is missing. An `execute` fetch held by a `webfetch` address rule opens an ordinary question whose card says the address is not known, for an ask rule and a deny rule alike (never a refusal, never a right beyond that call). `execute`, `worktree_*` and `automation.*` go through no rule (an `execute` fetch is judged as a `webfetch`). An `allow` rule does not yet apply to OpenCode: its tool names are not proved, so OpenCode's own question stays.",
      ],
    },
    session_commands: {
      effect: "read",
      examples: [
        {
          label: "Slash commands starting with /sk",
          args: { sessionId: "sess_abc123", name: "/sk" },
          outcome: "Compact rows (name, description, hint, scope), paged by `limit` (default 50) and `cursor`.",
        },
      ],
      returns: "Rows and `nextCursor`; `full: true` adds the harness's own blobs.",
      pitfalls: ["The names that `session_command_self` accepts are this list intersected with the harness manifest's self-command allow list."],
    },
    session_bg_task_tail: {
      effect: "read",
      examples: [
        {
          label: "Peek at a running background command",
          args: { sessionId: "sess_abc123", taskId: "task_1" },
          outcome: "The task's info (kind, description, status) and the last lines of its output.",
        },
      ],
      returns: "Task info and an output tail.",
      pitfalls: ["`taskId` comes from `backgroundTasks` on `session_list`. A task that already finished is dropped moments later and the call errors."],
    },
    session_evidence: {
      effect: "read",
      examples: [
        {
          label: "Evidence for a judge",
          args: { sessionId: "sess_abc123" },
          outcome: "Label, cwd, adapter, status, keepAlive, awaitingInput, busy, idle minutes, the last ~10 turns (about 3 KB, newest first) and, in a linked worktree, branch, dirty counts, ahead/behind and PR state.",
        },
      ],
      returns: "The object that `session_judge_jev` takes as `evidence`.",
    },
    session_judge_jev: {
      effect: "external",
      examples: [
        {
          label: "Ask the judge about an idle session",
          args: { sessionId: "sess_abc123", evidence: { label: "docs-lot", status: "running", idleMinutes: 45 } },
          outcome: "`{ ok: true, verdict, confidence, probabilities, model }` where verdict is one of done, abandoned, blocked, needs-input, active.",
        },
      ],
      returns: "`verdict` and `confidence`; a failure is `{ ok: false, error }` and never a tool error.",
      pitfalls: [
        "Needs the `JEV_API_KEY` secret on the daemon; without it the answer is `{ ok: false, noKey: true }`.",
        "It judges only: nothing is closed. Act on the verdict with `session_wrapup_apply` or `session_mark_completed`.",
        "The default model is `jev-latest`.",
      ],
    },
    session_screencast_frame: {
      effect: "read",
      examples: [
        {
          label: "Current frame of a session's browser tab",
          args: { sessionId: "sess_abc123" },
          outcome: "One JPEG image.",
        },
      ],
      returns: "An image, same as the screencast HTTP route.",
      pitfalls: [
        "A missing tab and an unreachable browser give the same single error message.",
        "Frames are cached about 800 ms: poll no faster than every 1.5 s. An agent session may only ask for its own id.",
      ],
    },
  },
})
