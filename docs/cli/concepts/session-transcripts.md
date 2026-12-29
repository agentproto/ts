# Session transcripts

Every `agent-cli` session the daemon spawns (claude-code, hermes,
mastra-agent, …) gets a structured, append-only transcript on disk —
independent of the adapter's own persistence, and independent of the
in-memory ANSI ring buffer that powers `sessions --attach`. It's what
lets `agentproto sessions export`, the raw events endpoint, or any
other frontend reconstruct a session's actual turns (prompts, text,
tool calls, plans, usage) instead of replaying raw stream bytes.

## What's persisted, and where

```text
~/.agentproto/sessions/<sessionId>/events.jsonl
```

The root is configurable via the daemon config's `sessions.eventsDir`
key (see [`reference/config-schema.md`](../reference/config-schema.md));
the default above is unchanged when the key is absent. A spawn response
(`agent_start`'s descriptor) carries the resolved absolute path of the
session's own transcript as `descriptor.eventsPath`.

One JSON object per line, written at the same tap point that flattens
`StreamEvent`s into the ring buffer — but *before* that flattening, so
no structure is lost. Every line has:

```jsonc
{ "seq": 42, "ts": "2026-07-03T01:12:04.512Z", "kind": "text-delta", "sessionId": "ses_abc12", /* …kind-specific fields */ }
```

- `seq` — monotonically increasing per session, starts at 1 and resumes
  from the highest `seq` already durable on disk when a fresh writer
  reopens the session after a daemon restart (never restarts at 1 mid-file).
  Used as the cursor for incremental polling (see
  [`verbs/sessions.md`](../verbs/sessions.md#raw-events-http)).
- `ts` — ISO 8601, stamped at write time.
- `kind` — one of the event kinds below.

The file is opened in append mode and only ever grows. It's plain
on-disk state, not held in the daemon's memory, so a session's
history is still there — readable by `sessions export` or the raw
events endpoint — after a daemon restart, even though the in-memory
ring buffer is not. A session that gets a fresh agentproto id (e.g.
via `sessions restart`) gets its own new `events.jsonl`; it doesn't
append to a prior session's file.

## Event kinds

| Kind | Fields (beyond `seq`/`ts`/`kind`/`sessionId`) | Notes |
|------|------------------------------------------------|-------|
| `system-prompt` | `text` | Daemon-composed system preamble of a spawned child's initial prompt, written before the matching `user-prompt` (whose `text` has the preamble stripped). |
| `user-prompt` | `text`, `source?`, `blocks?`, `attachments?` | The outgoing message for a new turn. Named `user-prompt` (not ACP's `agent-prompt`) to avoid clashing with the kind below, which means the opposite direction. `source` records prompt provenance when a supervisor/session injected the prompt (e.g. `agent:<sessionId>`), surfaced in UIs as "SUPERVISOR ASKED". Inline bytes are materialized as attachments and referenced compactly. |
| `session-message` | `message` | One daemon-attested typed message delivered as a turn prompt (the envelope plus its content); never recorded as `user-prompt`. |
| `session-message-sent` | `messageId`, `to`, `messageKind`, `urgency`, `replyAddress?`, `text?`, `textTruncated?` | Sender-side mirror of a session message, so a viewer can show what was sent without reading the recipient's transcript. The body is bounded (4000 UTF-16 code units) and flagged when cut. |
| `text-delta` | `text`, `partial?` | Assistant reply text. Streamed chunks are coalesced up to each newline; a trailing fragment with no newline yet is flushed after a 250ms debounce with `partial: true`. |
| `thought` | `text`, `partial?` | Same coalescing/debounce behavior as `text-delta`, for reasoning/thinking output. |
| `tool-call` | `toolCallId`, `toolName`, `arguments`, `isUpdate?` | One record per tool invocation. `isUpdate: true` marks an enrichment (newest snapshot of the arguments) rather than a second call; consecutive updates for the same call are coalesced. |
| `tool-result` | `toolCallId`, `result`, `isError` | Correlates to a prior `tool-call` via `toolCallId`. |
| `tool-call-record` | `tool`, `command?`, `args?`, `isError`, `durationMs?`, `createdPrUrl?`, `createdPrNumber?` | Normalized one-line tool-call record echoed after a `tool-result`; reads through the same unified log as command-proxy calls. |
| `agent-prompt` | `toolCallId`, `options`, `request?`, `question?`, `planApproval?` | The agent asking the human a question (e.g. a tool permission prompt) — ACP's own "agent-prompt" direction. `request` is the AIP-45 typed kind (`tool-permission` \| `question` \| `plan-approval`; absent reads as `tool-permission`); `question` and `planApproval` carry the matching payload when present. |
| `permission-resolved` | `toolCallId`, `decision`, `optionId?` | Durable counterpart to an `agent-prompt` ask, written when the request is approved, denied, or cancelled. `decision` is `"approve"`, `"deny"`, or `"cancelled"`; `optionId` mirrors the chosen option when one was offered (e.g. `allow_always`). |
| `plan` | `entries` (`{content, priority, status}[]`), `title?` | Structured plan/todo-list snapshot. |
| `usage_update` | `size`, `used`, `cost?`, `tokensIn?`, `tokensOut?`, `cacheReadTokens?`, `cacheWriteTokens?`, `reasoningTokens?`, `model?`, `reportedSize?` | Context window usage and any cumulative token counts the adapter reported; the optional fields are present only when the adapter reported them. |
| `usage_snapshot` | `model?`, `costUsd?`, `paidCostUsd?`, `tokensIn?`, `tokensOut?`, `cacheReadTokens?`, `cacheWriteTokens?`, `reasoningTokens?`, `outputIncludesReasoning?`, `textTokens?`, `genWallTokens?`, `genWallMs?`, `textWallTokens?`, `textWallMs?`, `reasoningWallTokens?`, `reasoningWallMs?`, `turns?`, `toolCalls?`, `durationMs?`, `contextSize?`, `contextUsed?`, `billing?`, `source` | Durable cumulative usage recap, written at turn-end, on exit and on reader usage polls (and mirrored synchronously into the usage journal with the same `ts` and `seq`). All counters are cumulative since the start of the session; an absent field means unreported, never zero. `source` is `adapter`, `computed`, `no-pricing` or `none`; `billing` is `subscription`, `api-key`, `free` or `unknown`. Does not carry attribution (profile, harness, workspace, parent): that rides on the descriptor and the journal. |
| `usage_generation` | `id`, `startedAtMs?`, `finishedAtMs?`, `tokensOut?`, `reasoningTokens?`, `outputIncludesReasoning?`, `firstTextAtMs?`, `lastTextAtMs?`, `firstReasoningAtMs?`, `lastReasoningAtMs?` | One row per model generation, as the harness's own record describes it, written when an adapter reports generation usage. Rows are deduped by the native `id` (last row wins), and absent fields are omitted rather than zeroed. Read back to compute per-generation speeds. |
| `mode-changed` | `modeId`, `previousModeId`, `cause`, `reason?` | AIP-45 mode switch. `cause` is `"caller"` (the host's own `setSessionMode` echo) or `"agent"` (the agent moved itself); `reason` is optional free text. Recorded in the transcript, relayed from sandbox sessions, exported, and shown as a `[mode]` output line. |
| `turn-end` | `reason` | Marks the end of a turn. |
| `notice` | `text` | A daemon-side system notice (for example an interrupted-turn banner), shown as a system message. |
| `background-task` | `phase`, `task` | Background-task lifecycle update (started / updated / settled). |
| `available-commands` | `commands` | The adapter's available slash commands snapshot. |
| `mcp_app_tool_call` | `server`, `tool`, `originToolCallId`, `isError`, `durationMs` | A tool call an MCP app iframe made through the daemon, recorded apart from harness tool calls. |
| `error` | `error` (`{message, code?, data?}`) | A turn-level error. |

Any event kind the writer doesn't recognize is dropped silently, the
same way the ring-buffer projector ignores kinds it doesn't switch on
— a forward-compatible default rather than a hard failure.

### Pulling usage on demand: `session_usage`

`usage_update` above is passive — it only shows up in the transcript when
the adapter emits one. To pull a session's usage on demand instead, call the
`session_usage` MCP tool with a `sessionId`: it returns the full usage
projection (model, cost, token/cache/reasoning counts, context size/used,
turns, tool calls, duration and timing counters, `source` and `billing`)
together with the derived `speed` block — output, text and reasoning rates
with their coverage — without waiting for the next `usage_update` event. A
rate whose tokens or wall time were never measured is omitted, never `0`, and
a session with no timing counters simply carries no `speed` block.
`agentproto sessions speed <id>` prints the same numbers from the CLI.

### Text fidelity

`text-delta` and `thought` records are byte-for-byte reconstructable:
each written line keeps its own trailing newline (a blank line is
persisted as `"\n"`, not `""`), and only the still-buffered tail
fragment — one that hasn't hit a newline yet — lacks one, because
that's exactly how it arrived from the adapter. Anything reading the
file back (the raw events endpoint, `agent_export` markdown) can
concatenate `text` fields directly without reintroducing or losing
line breaks.

## PTY sessions are bytes-only, by design

`terminal` (PTY) and `command` sessions never call into the
transcript writer — they have no structured `StreamEvent` source to
begin with (a PTY is raw bytes: ANSI escapes, alt-screen, arbitrary
program output), so there's nothing to capture beyond what the ring
buffer already holds. Only `agent-cli` sessions — driven through ACP,
which does emit structured `StreamEvent`s — produce an
`events.jsonl`. `agentproto sessions export` and the raw events
endpoint both 404 for a PTY session id.

## Native vs daemon stores

`events.jsonl` is agentproto's own capture, available for *any*
agent-cli session regardless of adapter. Two adapters additionally
persist their own conversation history independently:

- **claude-code** — `~/.claude/projects/<cwd-with-slashes-as-dashes>/<adapterSessionId>.jsonl`
- **hermes** — `state.db` in the session's private hermes home
  (`~/.agentproto/adapter-config/<session id>`; `~/.hermes` for a session
  older than private homes). SQLite, read via `node:sqlite`

`agentproto sessions export` and `agent_export` can read from either:
`source: native` re-reads the adapter's own store (richer for the two
adapters that have one — e.g. hermes exposes token/cost breakdowns
straight from its DB), `source: daemon` always reads `events.jsonl`,
and the default `source: auto` prefers native and falls back to
daemon when there's no native strategy for the adapter or the native
store can't be read. See
[`verbs/sessions.md`](../verbs/sessions.md#export-id-or-name) for the
exact flag/query semantics.

## See also

- [`verbs/sessions.md`](../verbs/sessions.md) — `sessions export`, the
  raw events endpoint, and prompt-delivery error semantics
- [`verbs/chat.md`](../verbs/chat.md) — the REPL that drives the
  prompt endpoint turn by turn
