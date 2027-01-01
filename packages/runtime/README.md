# @agentproto/runtime

The long-running gateway that turns an agentproto workspace into a live runtime. Composes the MCP server (CRUD verbs), HTTP transport, HEARTBEAT.md autonomy loop (deprecated: use cron or routines), conversation persistence, and the **sessions registry** (agent CLIs, raw spawns, and real PTY-backed terminals).

Used directly by [`@agentproto/cli`](../cli/README.md)'s `agentproto serve` verb. Also embeddable when you want to host the same surface inside another Node process (the playground gateway, app-specific deployments, etc.).

```bash
npm install @agentproto/runtime
```

## Quick start

If you just want a daemon, use the CLI — `agentproto serve` wires this package end-to-end with adapter resolution, PTY support, and tunnel reconnect logic. The docs below cover the **embedding** path.

```ts
import { createGateway } from "@agentproto/runtime"
import { loadNodePtyFactory } from "@agentproto/cli/util/pty-factory" // optional

const gateway = await createGateway({
  workspace: "/abs/path/to/workspace",
  specs: [],                                  // AIP doctype specs (optional)
  port: 18790,
  // Optional: enable POST /sessions/terminal + WS /sessions/:id/pty
  spawnPty: await loadNodePtyFactory() ?? undefined,
  // Optional: enable POST /sessions/agent + agent_start MCP tool
  resolveAgentAdapter: async slug => { /* return AgentAdapter or null */ },
  listAgentAdapters: async () => [ /* AdapterInfo[] */ ],
})
console.log("gateway up at", gateway.url)
// ... later
await gateway.stop()
```

A per-boot bearer token is generated automatically and written into the daemon's registry entry `~/.agentproto/daemons/<port>.json` (mode `0600`; the per-boot token is kept in the daemon's own home only, and the workspace `runtime.json` carries no token). Override with `createGateway({ token })` if you have your own.

## What the gateway exposes

| Surface           | URL                                      | Notes                                                  |
|-------------------|------------------------------------------|--------------------------------------------------------|
| Health            | `GET /health`                            | Daemon status: workspace, uptime, `startedAt`, version, build identity (`sha`, `builtAt`, `source`), pid, node path, entry point — always public                     |
| Events (SSE)      | `GET /events`                            | RuntimeEvents stream                                   |
| MCP               | `POST /mcp` (Streamable HTTP)            | Stateless mode; per-request transport                  |
| Identity          | `GET /identity`                          | Caller identity counters (session tokens, shadow mode) |
| Conversations     | `GET /conversations` / `GET /conversations/<id>` | Markdown bodies                                |
| Adapter discovery | `GET /adapters` / `POST /adapters/:slug/install` | When `listAgentAdapters` / `installAgentAdapter` is wired |
| App scope mounts   | `POST /apps/:appId/apply` / `DELETE /apps/:appId/apply` / `GET /scopes/:scopeId/apps` | Mirrors MCP `app_apply` / `app_unapply` / `app_list_applied`; needs `appRegistry` |
| Sessions list     | `GET /sessions` / `GET /sessions/:id` / `GET /sessions/summaries` | id-or-name in `:id`; summaries are lightweight + paginated |
| Session usage     | `GET /sessions/:id/usage`                | REST twin of `session_usage` MCP tool; add `?includeSubtree=1` to roll up cost + tokens over all descendant sessions |
| Agent spawn       | `POST /sessions/agent`                   | Long-lived ACP agent (needs `resolveAgentAdapter`)    |
| Interrupt turn    | `POST /sessions/:id/interrupt`           | Cancel the in-flight turn; session stays alive        |
| Terminal input    | `POST /sessions/:id/terminal/input`      | Write raw input into a live PTY session               |
| Rename session    | `PATCH /sessions/:id`                    | Set or clear `title`/`label`; `slug` sets the new slug (409 `slug_taken` if held) |
| **PTY spawn**     | **`POST /sessions/terminal`**            | Needs `spawnPty` factory                              |
| **PTY attach**    | **`WS /sessions/:id/pty`**               | JSON frames `{kind:data|input|resize|exit|ping|pong}`; multi-subscriber, min-size resize, ring-buffer replay |
| SSE attach        | `GET /sessions/:id/stream`               | Line-by-line text events                              |
| **Chat stream**   | `POST /sessions/:id/chat`                | Send a follow-up prompt + fan RAW transcript into the `ai` v6 UI message stream |
| **Chat (create)** | `POST /sessions/chat`                    | Spawn a session + stream its first turn as chat (needs `resolveAgentAdapter`) |
| Kill / forget / gc | `POST /sessions/:id/kill`, `DELETE /sessions/:id`, `POST /sessions/gc` | SIGTERM, drop from registry, bulk archive terminal sessions |
| Browser snapshot  | `GET /sessions/:id/screencast.jpg`       | One Bureau screenshot of the newest open tab owned by `:id`, fetched as `:id`; daemon bearer or a link token whose `sessionId` / `browserSessionId` claim is `:id` |
| **Browser live**  | `GET /sessions/:id/live.mjpeg`           | Relays Bureau's live MJPEG of that same tab (`browser_live_view` as `:id`, `reuse: true`, 8 fps, 600 s), piped verbatim with `x-live-stream-id`; never stops the stream; Bureau's token URLs never leave the daemon (loopback only). Same gate as the snapshot. Uniform `404 no_live_stream` on any miss, `429 live_relay_busy` over 3 relays per session or 12 per daemon (`src/sessions/live-relay.ts`) |
| Browser live replay | `GET\|HEAD /sessions/:id/live/:streamId/replay.mp4` | The kept video of one of the last 5 streams relayed for `:id` (in memory, 24 h), `range` passed through (200, 206, 416); unknown stream or a Bureau 404 while encoding is the uniform 404. Same gate |
| Session PRs       | `GET /sessions/:id/prs`                  | Live GitHub state of every PR the session opened (`openedPrs`), read through the daemon's `gh`: number, url, title, draft, state (`open`/`merged`/`closed`), base/head refs, mergeable state, review decision, CI checks (name/status/conclusion + `total`/`truncated`, read cap 100) and changed files (path/additions/deletions, capped at 100 with `total`/`truncated`). At most 20 PRs are enriched per page (`truncated`/`totalOpened` on the page when more were opened), with bounded parallel `gh` calls. Cached per session for 30 s (keyed by the current PR list); `partial: true` + `reason` when GitHub is unreachable. Same gate as the browser routes (daemon bearer or a link token whose `sessionId` claim is `:id`) |

### MCP tool surface

The `/mcp` endpoint exposes the core toolset plus several opt-in / feature-gated families:

| Tool family | Notes |
|-------------|-------|
| `agent_start` / `agent_prompt` / `agent_output` / `agent_kill` / `agent_interrupt` | Long-lived ACP agent lifecycle |
| `terminal_start` / `terminal_input` / `terminal_output` / `terminal_kill` | Raw PTY sessions |
| `session_list` / `session_tree` / `session_usage` / `session_restart` / `session_migrate` / `session_rename` | Session management (`session_migrate` resumes a sandbox session on a new box) |
| `session_screencast_frame` | Read-only: the current frame of a session's own open Bureau browser tab as one MCP `image` (same reader as `GET /sessions/:id/screencast.jpg`); one fixed miss message; a caller session may only ask for its own id |
| `app_install` / `app_run` / `app_list` / `app_status` / `app_stop` / `app_apply` / `app_unapply` / `app_list_applied` | App-kit apps |
| `app_data_read` / `app_data_write` / `app_data_list` / `app_data_migrate` | App-scoped durable data plane, anchored at the app's `dataDir` (default `<dir>/data`; `app_install {dataDir}`) |
| `app_state_append` / `app_state_get` / `app_state_list` | App-scoped **state ledger** (`<stateDir>/events.jsonl`, under `~/.agentproto/app-state/`) — append-only, zod-validated event envelope, fold to a stage snapshot; see below |
| `harness_preset_list` / `harness_preset_create` / `harness_preset_delete` / `harness_preset_set_default` | Persisted harness→auth-profile presets (new) |
| `review_run` / `review_status` / `review_cancel` / `review_ledger` / `review_export` | [`@agentproto/review`](../review) host: run a REVIEW.md binding over a git range (command lanes as subprocesses, agent lanes as child reviewer sessions), fold a `pass`/`block`/`incomplete` verdict, and record the attestation in the review ledger (`~/.agentproto/reviews`) (new) |
| `workspace_brain_query` / `workspace_brain_status` / `workspace_brain_ingest` | Per-workspace transcript recall (new) |
| `memory_search` / `memory_list` / `memory_read` / `memory_write` / `memory_supersede` / `memory_archive` / `memory_dismiss` / `memory_recall` | [AIP-72](https://agentproto.sh/docs/aip-72) memory store (`@agentproto/memory`'s `FilesMemoryStore`, default root `~/.agentproto/memory`, config `memory.root`; an agent's AIP-42 `memory.store` wins when it names a files root). Any caller proposes; a commit, supersede, archive or dismiss needs the operator (no `callerSessionId`) or a session spawned with the `supervisor` role; an agent with `memory.enabled: false` writes nothing. `memory_recall` returns the moment block of the caller and journals what it handed over; an item with `recall` is changed only by the operator calling directly. This is a write policy on the existing loopback trust model, not a security control: a caller that omits `callerSessionId` is the operator. A spawned agent whose AGENT.md binds memory (`memory.enabled: true`, `store` or `anchors`) also gets a bounded digest of its in-force items in its system prompt, unless its adapter declares `capabilities.memory.inject: native-dir` (new) |
| `conversation_export` | Export a daemon transcript to a target adapter's native store, e.g. `claude-code` (new) |
| `conversation_open` / `conversation_turn` / `conversation_close` / `conversation_run` / `conversation_status` / `conversation_cancel` | Daemon-hosted conversations between agents, step by step (`open` / `turn` / `close`) or in one go (`run` / `status` / `cancel`), on a file journal and resumable after a daemon restart (new) |
| `jury_run` / `jury_status` / `jury_cancel` | [`@agentproto/jury`](../jury) host: each juror is a read-only child session kept for the whole run; blind scores, reveal, bounded debate, journalled and resumable with `resume` (new) |
| `llm_endpoint_*` (`start`, `stop`, `status`, `set_upstream_link`, `list_links`) | Local LLM Endpoint proxy sidecar — only when `features.llmEndpoint` is enabled (new) |

### MCP surface profiles

`POST /mcp` accepts `?profile=` to narrow the registered tool surface before
a client loads it. Profiles compose, order does not matter:

- `core`: the everyday working set (roughly 45 tools: agent lifecycle,
  session observation, messaging, policies/tasks, memory, files, commands,
  terminals, imported MCP calls, app run/status, PR open).
- `orchestrator`: the curated delegation set from
  `DEFAULT_ORCHESTRATOR_TOOLS` (spawn/drive/observe children, messages,
  policies, task ledger).
- `apps`: all `app_*` tools plus every installed app's dynamic
  `app_ui_<slug>` MCP Apps panel.
- `admin`: setup, tunnels, auth profiles, devices/join tokens, pairing,
  remote access, garbage collection, presets/bundles, inbound watchers,
  sentinels, cron, and local LLM endpoints.
- `full`: everything. This is the default when no profile is named, so
  existing callers are unchanged.

```text
POST /mcp?profile=core,apps
```

To set a daemon-wide default, add `defaults.mcp.profile` to
`~/.agentproto/config.json` (same name/comma composition). A per-request
`?profile=` wins over the config. `?denyTools=a,b` still wins over any
profile, and `?allowTools=a,b` intersects with it. `tool_help` keeps
answering for tools outside the active profile and names the profile(s)
that expose them.

### App state ledger (`app_state_*`)

Per installed app, an append-only JSONL event log lives in the daemon's own
state dir, `~/.agentproto/app-state/<encoded appId>/events.jsonl`
(`InstalledApp.stateDir`, `src/app-state.ts`) — never in the app's source
tree. A ledger left at the old `<dataDir>/state/events.jsonl` is still read,
and moved over on the next append. One JSON object per
line: `{ id (ULID), ts, appRunId?, stage, item?, kind, by, payload }` with
`kind ∈ stage-started | gate-report | approval | stage-done | blocked | note`
and `by ∈ runner | human | policy | system`. Payloads are validated per kind
(`gate-report` needs `{ok, exitCode, report?}`, `approval` needs
`{approved, who}`, `blocked` needs `{reason}`).

- **Fold** — `foldAppStateEvents(events)` reduces the ledger to a stage-board
  snapshot `{ stages: { [stage]: { status: pending|running|gated-failed|
  blocked|done|approved, items?, lastGate?, lastEvent? } }, updatedAt }`.
  `stage-done` re-opens from any state (including `blocked`); `approval`
  marks the stage `approved`; events with `item` drive that item, not the
  stage status.
- **Access rule** — `app_state_append` is the daemon-owned write path and is
  NOT granted to app agents: the `/mcp` factory strips it from any request
  carrying `?callerSessionId=` (every daemon-spawned agent session), the same
  hard-gate plumbing as the role `denyTools` gate. The daemon runner (server
  side) and UI actions keep it, and it is never listed in an app's
  `ui.tools` unless a human-approval action explicitly needs it. Reads
  (`app_state_get`, `app_state_list`) are open, and `app_status` projects the
  folded snapshot read-only as `state.snapshot` whenever a ledger exists.

### Auth model

- `Authorization: Bearer <token>` required on **mutating** `/sessions/*` routes (POST/PATCH/DELETE) and the PTY WS upgrade.
- **No loopback bypass** for those routes — the threat being defended against is a browser fetch from a localhost-loaded page, which IS loopback. A browser can't read the registry entry (mode 0600); a same-user process can.
- Read routes (`GET /sessions`, SSE `/stream`) stay open for read-only telemetry compatibility.
- The optional `auth?: AuthOptions` field on `createGateway` is for the *tunnel* bearer (Cloudflare-fronted public surface), independent of the per-boot token. It gates `/mcp`, `/events`, `/conversations*`, and the heartbeat tick route, with a loopback bypass for requests that never crossed a tunnel (127.0.0.1/::1 with no `X-Forwarded-For`).
- `agentproto serve` wires this from `daemon.authToken` in `~/.agentproto/config.json` (or `--auth-token`) when set, so the gateway can boot already gated with a stable token — no `remote_enable` call, and it survives restarts since it isn't held in memory. `RemoteController`'s `remote_enable` MCP tool is a separate, complementary mechanism: it always mints a fresh in-memory token and opens a Cloudflare quick tunnel, and takes precedence over `daemon.authToken` while active.


### Session identity tokens (shadow mode)

A `callerSessionId` (query or `x-agentproto-caller-session-id` header) is a claim, not proof. With `defaults.identity.sessionTokens: "shadow"` (the default) the daemon mints a token per spawned claude-code or hermes session and sends it as `x-agentproto-session-token` on the session's daemon self-mount.

- Only the token's SHA-256 hash is kept, in `$AGENTPROTO_HOME/session-credentials.json` (mode 0600, reloaded at boot). The raw token goes to the adapter's own copy of its mounts and nowhere else: never on `SessionDescriptor.mcpServers`, `sessions.json`, `events.jsonl`, a log or a read route.
- Every restart, lazy resume and continue-fresh mints a fresh token; a session's tokens are revoked when it retires.
- The same token is also written, at every start of a local claude-code or hermes session (spawn, restart, lazy resume, continue-fresh), to an owner-only file (`session-token-<id>`, mode 0600, in the session's isolated config dir, never under the working directory). The child's env carries only its path, in `AGENTPROTO_SESSION_TOKEN_FILE`, assigned last with the identity variables: the token itself is never an environment variable, so `env` cannot put it in a transcript. The file also holds the session id and the port of the daemon that minted it. A new start of the same id replaces the file and the earlier token stops working; the file is removed when the token is revoked, when a start fails, and by a sweep at boot (a session revoked after a daemon restart keeps its file, holding a dead token, until the next boot sweep).
- The CLI (`daemonFetch`, the direct daemon calls, `mcp-app`) sends `x-agentproto-session-token` from that file only to the loopback daemon on the minting port, and only when any caller-session claim on the URL or headers names the same session. Anything else (another port, a non-loopback host, a claim for another session, a missing or malformed file) sends nothing and the call is served as before. It never sends the operator proof as well.
- On `/mcp` and on the routes that read the caller identity, each request is classified as `verified`, `mismatch`, `invalid_token`, `claim_only` or `anonymous`. `GET /identity` returns `{ mode, counters, byRoute, since }`. Nothing is refused or reclassified: this is the measurement for the enforcement step.
- `"off"` mints nothing, adds no header and observes nothing. The value applies to sessions spawned after the change.
- Not covered yet: the scoped `/mcp/orchestrator?scope=` mount (keeps its own scope token), sandbox and device forwards, adapters that write their mounts to a file (mastracode print arm), and sessions started by a workflow step, the supervisor's gate judge or an inbound watcher (no token at all yet, neither mount nor file).
## Worktree isolation policy

`agent_start.worktree` isolation is decided by `worktrees.isolation` in
`~/.agentproto/config.json` (or the `AGENTPROTO_WORKTREES_ISOLATION` env,
which wins). Three modes — see `WorktreeIsolationMode` in
[`config.ts`](./src/config.ts) and the decision matrix in
[`worktree-isolation.ts`](./src/worktree-isolation.ts):

- `"on-request"` (default) — isolates only when the caller explicitly passes
  `worktree`.
- `"always"` — every **root** (depth-0) spawn is provisioned into a fresh
  `<worktrees.root>/<repo>/<slug>` worktree on branch `wt/<slug>` cut from
  `origin/main`, whether or not the caller asked. A `cwd` outside any git
  repo has nothing to isolate, so it spawns plain.
- `"never"` — isolation is off; an explicit `worktree` request is rejected
  loudly rather than silently ignored.

**Depth-0 only.** A spawn made *through* an orchestrator's scoped sub-gateway
(depth > 0 — including any `agent_start` a supervisor session issues itself,
even with `attach: false`) always inherits its parent's working tree; the
`always` policy never provisions a second worktree for it, and an explicit
`worktree` request at depth > 0 is rejected (use `sandbox` for child
isolation instead). To exercise `always` end-to-end you need a genuine root
spawn — e.g. `agentproto sessions start <adapter> --cwd <repo>` from a shell,
not an `agent_start` call made from inside another session.

**Config key gotcha:** the field is nested — `{"worktrees": {"isolation":
"always"}}` — NOT a top-level `worktreeIsolation` key. The loader
(`loadWorktreeIsolation` / `loadConfig`) silently ignores unknown top-level
keys, so a hand-edit that adds `worktreeIsolation` at the top level parses
fine, `agentproto config show` will happily print it back, and the policy
still silently resolves to the `"on-request"` default — no error, no spawn
behaviour change. Verify with `agentproto sessions --json` after a root spawn
and check the descriptor for `worktreePath`/`worktreeId`, not just the config
file's contents. Config is re-read from disk on every spawn (no caching), so
a fix to the key takes effect on the next `agent_start`/`sessions start` —
no daemon restart needed.

## SessionsRegistry

Exposed via `gateway.sessions`. Useful when you want to register externally-spawned children (e.g. tunnel-driven spawns) or programmatically attach without going through HTTP.

```ts
gateway.sessions.spawnPty({
  argv: ["bash", "-l"],
  cwd: gateway.workspace,
  workspaceSlug: "default",
  cols: 120,
  rows: 40,
  name: "ops-shell",
})

const handle = gateway.sessions.attachPty(
  "ops-shell",
  { cols: 120, rows: 40 },
  (chunk) => process.stdout.write(chunk),
  (evt) => console.log("exited", evt.exitCode),
)
handle?.write("uptime\n")
handle?.resize(80, 24)
handle?.detach()
```

Other methods: `spawn` (raw `child_process.spawn`), `spawnAgent` (ACP), `register` (adopt an external `ChildProcess`), `attach` (SSE-style line subscription), `kill`, `forget`, `findByIdOrName`, `writeTerminalInput`, `readTerminalOutput`, `shutdown`. See [`sessions.ts`](./src/sessions.ts) for the typed surface.

## Chat routes — `POST /sessions/:id/chat` and `POST /sessions/chat`

The chat routes turn a daemon session into an AI-SDK v6 "UI message stream": they enqueue a user prompt on the session and fan the daemon's RAW transcript records (`events.jsonl`, the shapes `@agentproto/transcript-fixtures` documents) into a stream of `UIMessageChunk` objects — the protocol `ai`'s `createUIMessageStreamResponse` emits (`data: <JSON chunk>\n\n` SSE frames + `x-vercel-ai-ui-message-stream: v1`). The mapping is the pure `createTranscriptToUiMapper(sessionId)` from [`chat-stream.ts`](./src/chat-stream.ts); the background replay + live subscribe use the same `deliverRecordsExactlyOnce` machinery as `/sessions/:id/events/stream`, so a client sees no duplicate and no hole.

### Route contract

**`POST /sessions/:id/chat`** — enqueue a follow-up turn on an EXISTING session and stream its output.

- Method / path: `POST /sessions/:id/chat` (id-or-name, like `/sessions/:id/events`).
- Body (JSON): `{ "prompt": string, "interrupt"?: boolean, "source"?: string }`. `prompt` (non-empty) is required; `interrupt: true` cancels a mid-turn and redirects the same session (mirrors the MCP `agent_prompt` tool); `source` overrides the recorded provenance (default `http:chat`).
- Response: 200 with `Content-Type: text/event-stream`, header `x-vercel-ai-ui-message-stream: v1`, body a sequence of `data: <UIMessageChunk JSON>` frames ending in `data: [DONE]`. Adverse outcomes fail before any stream byte: `400` for a missing/invalid `prompt`, `404` for an unresolvable session, `409 {error:"session_not_alive"}` for a dead session, `409 {error:"prompt_rejected"}` when a busy session refused the prompt without `interrupt` (this is exactly the admission error `enqueuePrompt` throws).

**`POST /sessions/chat`** — create-and-chat variant. It REUSES the exact `/sessions/agent` spawn core: the same `spawnAgentSession` function and the same shared body→args mapper (`buildSpawnSessionHttpArgs`, kept in `http-server.ts` so the two surfaces can't drift from each other or from the MCP `agent_start` tool). Body is the `/sessions/agent` spawn fields (e.g. `adapter`, `cwd`, `workspaceSlug`, `orchestrator`, …) **plus a required `prompt`** (the opening user message). On success it does NOT return a 201 descriptor like `/sessions/agent` — it immediately bleeds the session's first turn into the chat stream above. Requires the host-injected `resolveAgentAdapter` (otherwise `501`).

Why not a second, lighter spawn path? Because the spawn surface (orchestrator / mcpServers / worktree / access / presets / …) is genuinely large and already validated in one place; duplicating a slice of it here would create two divergent spawn contracts. Sharing `spawnAgentSession` + `buildSpawnSessionHttpArgs` means `/sessions/chat` inherits every fix to either by construction. The cost is that `/sessions/chat` accepts the same (wide) body as `/sessions/agent`; callers wanting a minimal contract should use `/sessions/agent` (to create) then `/sessions/:id/chat` (to stream follow-ups).

### Record → `UIMessageChunk` mapping

Replayed in `seq` order, each RAW record maps as follows (see `chat-stream.ts` for the authoritative switch, under conformance test):

| RAW kind | Emitted chunk(s) |
|---|---|
| `user-prompt` | none (echo of the user's input, not assistant output) |
| `thought` | `reasoning-start` (once per run) + `reasoning-delta` (per fragment) + `reasoning-end` at the segment boundary |
| `text-delta` | `text-start` (once per run) + `text-delta` (per fragment) + `text-end` at the boundary |
| `tool-call` | `tool-input-available {toolCallId, toolName, input: arguments}` (`isUpdate` re-emits with the fresh snapshot) |
| `tool-result` | `tool-output-available {toolCallId, output: result}` (RAW `result`, unwrapped) — or `tool-output-error {toolCallId, errorText}` when `isError` |
| `tool-call-record` | none — DELIBERATE skip (bookkeeping that duplicates `tool-call` + `tool-result`) |
| `permission-resolved` | custom data part `data-tool-call-approval` (CONDITION 4, below) |
| `turn-end` | `finish` (`finishReason: "stop"` for `reason: "turn-complete"`; omitted when nothing maps cleanly) |
| any other kind | `{type:"error", errorText:"unhandled transcript record kind: <kind>"}` + a server-side `console.error` (CONDITION 2 — never a silent swallow) |

### Custom data part: `data-tool-call-approval`

A resolved permission decision (`permission-resolved` records) travels as a custom data part:

```json
{"type":"data-tool-call-approval","data":{"toolCallId":"call_fixture_01","decision":"allow","optionId":"once"}}
```

We use a `data-*` custom part rather than the `ai` v6 native `tool-approval-request` chunk (which has `approvalId`/`signature`) because the latter models a PENDING approval request (before execution), whereas our transcript only ever contains the already-RESOLVED final decision (`permission-resolved`). The `tool-call-approval` name is aligned with Mastra's `tool-call-approval` vocabulary for future consistency, not with the native chunk, which does not match our data. The generic data-part type in `ai` v6 is `DataUIMessageChunk` = `{ type: \`data-${NAME}\`, id?, data, transient? }`, so `data-tool-call-approval` is a first-class protocol citizen.

### Known gap — pending approval requests do NOT flow through this route yet

Only `permission-resolved` (the final decision) transits the chat stream today. PENDING permission requests (the same class of thing `ai` models as `tool-approval-request`, and Mastra as `tool-call-approval`) are **not** yet surfaced by this route — there is no per-turn "request is waiting for a human" event in this stream. That is a known gap, out of scope for this work package, not an oversight; closing it (emitting a pending-approval data part when the daemon holds on a permission) is future work.

## Browser adapters and page tools

The daemon, `POST /sessions/browser` and the CLI resolve browser adapters (`camofox`, `bureau`, `chromium`, `chrome-live`) through one table, `defaultBrowserAdapterResolution()`, backed by the `@agentproto/adapter-browser` facade.

The daemon's MCP browser tools no longer drive any of these adapters (P4b deletes the chrome-live implementation; only the HTTP routes above still reach it). Every browser tool forwards to Bureau, the local browser service imported as an MCP, with the calling session id on each call so Bureau's tab ownership applies per agent session:

| Daemon tool | Bureau tool |
| --- | --- |
| `browser_navigate`, `browser_click`, `browser_fill`, `browser_select`, `browser_evaluate`, `browser_get_dom`, `browser_screenshot` | same name |
| `browser_press_key` | same name; Bureau takes only `key` and `modifiers`, so `selector` and `count` are refused with an error, never dropped |
| `browser_list_tabs` | `browser_list_owned_tabs` |
| `list_browsers` | `browser_list_instances` (Bureau instances, not session descriptors; a `notes` entry says so) |
| `browser_screencast_start` / `_frame` / `_stop` | `browser_record_start` / `_frame` / `_stop` (pass the owned `tabId`; `fps`, `format` and `encode` are forwarded, `quality`, `everyNthFrame`, `maxWidth` and `maxHeight` are dropped and noted) |
| `browser_extract_text` | `browser_get_dom`, then the daemon's own `extractPageText` (the `fetch_page` extractor): returns `{ title, text, url }` |
| `browser_scroll` | `browser_evaluate` with a fixed daemon-built script: `scrollIntoView` for a `selector` (passed as JSON data, never as code), `scrollBy` for `x`/`y`. No caller expression reaches Bureau through this tool. |

`tabId` and an optional `instance` are forwarded; the retired `sessionId` is accepted and ignored (noted in the result). `fetch_page` is the zero-browser fast path: a plain HTTP read, use it first for any public page and escalate to `browser_navigate` + `browser_extract_text` only on `blocked: true` or when the page needs JS/interaction.

Removed from the daemon: `browser_wait_for`, `browser_upload_file`, `browser_new_tab`, `start_browser`, `stop_browser`, `browser_status`, `browser_adapter_list`. Bureau itself has `browser_new_tab` and `browser_upload_file`: call them on the `bureau` MCP server or through `mcp_imported_call({ alias: "bureau", ... })`. Bureau gives each caller session its own tab on first use, so `browser_navigate` replaces `start_browser` + `browser_new_tab`.

`defaults.browser.builtin` decides how much of that surface the daemon registers:

- `"proxy"` (default): the tools above, forwarded to the Bureau MCP named by `defaults.browser.proxyImport` (`bureau` when unset). When that import is absent, each tool answers an error naming Bureau and the alias; it never falls back to a local browser.
- `"off"`: only `fetch_page`. No other browser tool is listed or callable.
- A legacy `"on"` (the retired chrome-live mode) is still read, as `"proxy"`, with a one-line warning in the daemon log. It never blocks the boot.

The tool list is fixed when `registerBrowserTools` runs, once per `/mcp` session, so a config change applies on the next MCP session rather than mid-session; no daemon restart is needed.

### Rendering a page to a file (`page_render`)

`page_render` is the file-shaped path: it renders a page with the daemon's own `chrome-headless-shell`, outside the agent's sandbox, and answers the result's path relative to the working directory. Call it when a file is what is wanted — `browser_screenshot` returns the image inline and needs the relay above — and in any session whose commands run under an OS sandbox, where a browser launch aborts and macOS shows the operator a crash dialog. It takes no binary path and no flag: `source` is an HTML file in the calling session's working directory or a public http(s) URL, `format` is `png` or `pdf`, and `out` is a plain file name in that directory. The result carries `path`, `format`, `bytes`, `width`/`height` and `blocked`, the number of the page's own loads the address policy refused.

It refuses a path outside that directory or in a credential folder, a file that does not open with a doctype or `<html`, a page over 5 MB, a URL carrying credentials or on port 22, 23 or 6379, an address that is local, link-local or private (nor a `.local`, `.internal` or `.localhost` name), and an existing `out` without `overwrite: true`; each refusal is one named code (`render:path_outside_workspace`, `render:not_html`, `render:url_denied`, `render:exists`...). A session confined without a network renders files only. It also refuses to pile up: a second render in the same session waits up to 60 s (`render:busy`), ten a minute are allowed (`render:rate_limited`), and a render past its deadline is `render:timeout`. `defaults.render.allowPrivateUrls` widens the addresses, `defaults.render.disabled` takes the tool off the surface; both are the operator's.

`render:unavailable` means no headless shell is installed on the host. Say so and stop — do not fall back to launching a browser, which is what the sandbox refuses. The operator installs it with `npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.agentproto/chrome-headless-shell`. `render:failed` is the other shape: the engine ran and the page did not render, so there is nothing to retry blindly.

## License

MIT — see [LICENSE](../../LICENSE).

## Blind vault secrets for sandbox sessions

`agent_start { sandbox, secrets }` is refused by default (`secrets_unsupported_target`). It is allowed
when the daemon runs a host relay: set `AGENTPROTO_SECRETS_SANDBOX_RELAY=1` **and**
`AGENTPROTO_SECRETS_AGENT_LANE=1`, plus `AGENTPROTO_SECRETS_SANDBOX_RELAY_URL` (the `https://` URL the
box uses to reach the relay; a loopback `http://` URL is accepted for a same-machine box) and optionally
`AGENTPROTO_SECRETS_SANDBOX_RELAY_LISTEN` (`host:port`, default `127.0.0.1:0`).

How it works: the host opens a scoped broker session (spaces / secret names from `secrets`) and mints a
short-lived relay token bound to that one box session. The box receives fake tokens, `HTTPS_PROXY`
pointing at the relay (the token rides as proxy basic auth), and a per-session public CA file. The relay
checks the token, then tunnels `CONNECT` to the loopback proxy of the broker session, which injects the
real values. No real value, broker address or broker credential is ever sent to the box. When the box
session ends, the relay token (and its open tunnels) and the broker session are revoked.

Limits:

- Egress goes through the host: the IP seen by remote services is the host's, and every request adds
  a hop (latency).
- The relay speaks `CONNECT` only, so HTTPS traffic; plain `http://` requests are not relayed.
- Expose the relay listener through a TCP-capable path (a TCP tunnel or VPN), not an HTTP-only ingress.
- A human approval cannot be answered from a box: entries gated by an approval are not supported for
  sandbox sessions (the local broker adapter refuses them).
- Device targets and vendor clouds stay unsupported.
