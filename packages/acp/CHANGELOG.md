# @agentproto/acp

## 0.19.0

### Minor Changes

- 4e6578a: A claude-code session in `auto` mode no longer gets an automatic "yes". Claude Code hands a call over as a permission request once its classifier has refused three in a row, or when it cannot check it, and the daemon approved it, undoing the refusal. Such a request is now refused at once, with no card and no wait, and so is a request raised by an `ask` setting of your own. The mode is read when the request comes, and an unknown or absent mode counts as `auto`.

  Unchanged: requests a permission rule speaks about, sessions that hold their requests, other modes, other adapters, and the requests outside a rule on a tool for which the daemon had to write an `ask` line on the whole tool (only those Claude Code raises with no reason of its own). `createAcpClient` takes a new `refusePermission` option.

### Patch Changes

- 7e04f12: The ACP client now advertises `clientCapabilities.session.notices`, so an agent's own messages (a hook's `systemMessage`, a model fallback) arrive as a `notice` stream event instead of being written into the reply text. The daemon keeps them as `[notice]` lines and transcript records, the chat route sends them as a `data-notice` part and the VS Code conversation shows them on their own line. An agent that follows the notice contract may not send its `info`-level messages at all.
- 329aa6a: Keep early frames until a pair is joined: the rendezvous broker buffers a parked socket's first frames (bounded) and flushes them in order on splice, the WebSocket frame adapter holds frames until the first subscriber and remembers an early close, and the pairing dial adapts inside the open handler so a flushed handshake hello is not dropped.
- af618fc: treat a malformed handshake frame as a failed handshake and refuse a malformed request instead of failing
- 820f261: A permission request the daemon refuses without asking (claude-code in `auto` mode) no longer reads to the agent as "User refused permission to run tool". The answer is a JSON-RPC error whose message says that nobody was asked, whether the auto mode classifier or another permission check raised the request, and what to do next; the call still does not run. Each refusal writes one line to the daemon's log with its cause, tool and session, never the call's input. `refusePermission` of `createAcpClient` now returns that text, or `undefined` to let the request through, instead of a boolean.

## 0.18.2

### Patch Changes

- 52a1d43: A turn whose ACP agent sent final assistant text and then went silent with no tool call still open now closes as `completed` instead of `watchdog-timeout`; the watchdog reason stays for a real stall (no text, an open tool call, or a non-text last work frame such as a tool result or a permission prompt).
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/manifest@0.6.0

## 0.18.1

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 0.18.0

### Minor Changes

- 42217df: The ACP client and server now run on `@agentclientprotocol/sdk` 2.x, still speaking ACP v1 on the wire.

  `AcpClient.connection` is now the SDK's `ClientConnection` and `AcpServer.connection` its `AgentConnection`, because SDK 2.0 removed `ClientSideConnection` and `AgentSideConnection`: call `connection.agent.request(method, params)` instead of a named method. `AcpClientOptions.handlers` keeps its shape and is exported as `AcpClientHandlers`. A `usage_update` with a negative or fractional `used` or `size` is now dropped by the SDK, and a terminal request the client has no handler for is answered with "method not found". The ACP server now also answers `initialize`, `authenticate`, `session/new` and `session/load`, which it does not implement, with "method not found" instead of an internal error.

- a86d48d: A Claude Code session now starts with the `ask` lines its written rules call for, and the daemon judges the questions those lines raise.

  At each start of a Claude Code session (launch, restart, resume, reattach at boot) the daemon reads the written rules and the identities of the session, turns them into native `ask` lines and sends them in `_meta.claudeCode.options.settings` of `session/new` / `session/load` (new `nativeSettings` option of the harness, new `NativeSettings` export). A rule that speaks about a tool, a command or a path makes Claude Code ask about the calls it recognises as matching; rules that cannot be read, or whose seal is missing, make it ask about everything (the start says so in one log line). A rule no line can spell (a category, for instance) writes no line and does not make the harness ask about everything: the session still sends the question to the daemon when the harness asks it, and the start says so in one log line. When no written rule touches the agent, nothing is sent and the session starts exactly as before.

  The question a line raises reaches the daemon through a new `rulesLook` option of the ACP client and the harness: it tells which permission requests the rules speak about (those are held and judged by the rules read at that moment, like a `permissionHold` session) and which they do not (those keep the answer they always had). A request whose tool name was not established is held, and a look that fails holds the request. A rule never makes a session more permissive than it is: when a rule speaks about a request, the permission handler is consulted once, and its refusal (in plan mode: writes, commands, plan exit, an MCP tool nobody granted) is the answer; the handler is called at most once per request. The identity the lines are computed under is the one the launch gives (operator, proof, launcher), since the session has no descriptor yet when its adapter starts. An operator's `permissionHold` keeps priority: the lines are added, the look is not.

  The lines are computed once per start: a rule written afterwards reaches the session at its next start. The runtime change is one wrapper around the adapter resolver, so every path that starts a Claude Code session gets the same lines. The translator now also keeps a rule's own precise line when a launcher of the chain has no operator (reason `launcher_not_identified`), instead of widening it.

  Limit: a session whose adapter runs in a sandbox or on a remote machine does not go through the daemon's adapter resolver on this host, so it gets no lines here.

- 20706e9: A held Claude Code permission prompt is now judged under the tool's own name, not under its title.

  The ACP permission request carries a title for a person to read ("Write new.txt", the command itself, "srv: ok"), and the call gate built its target from that title (`harness:claude-code/Write new.txt`), so a written rule for `Write`, `Bash` or `mcp__<server>__<tool>` never matched a real Claude Code prompt. The ACP client now accepts a `permissionToolName` resolver and puts its answer on the held prompt event as `resolvedToolName` (the title stays in `toolName` for display). The harness arm resolves it from the request's own `_meta` or from the `tool_call` announcement of the same call, never from the title. The call gate, the sealed payload, the daemon-served tool check and the hooks rules read that name. When the name cannot be established, the title can still make a rule ask or refuse, but it never gives a right: no `allow` is applied, no approval is used up, and no daemon tool is answered for.

  A `match.tool` of `.agentproto/hooks.json` now compares with the tool's own name too, where it compared with the title before: a hook rule written for a displayed title (such as `Write new.txt`) no longer matches, and one written for `Write` now matches the prompt titled "Write new.txt".

- 8c3fd6d: A fetch OpenCode makes inside `execute` that is held by a `webfetch` address rule has no address to read, so it opens an ordinary question whose card says the address is not known, for an ask rule and a deny rule alike: never a refusal on an unknown address, and never a right beyond that call.

  A session started with `permissionHold` now releases a question that only our line raised. The adapter reports, for each key it wrote, whether the config (files, inline value, agent blocks, read as OpenCode reads them) already asked or held a pattern for it; a question on a key that nothing asked before, with no rule speaking about the call, goes to the mode's usual answer and leaves no card. With any markdown agent file present nothing is released, since its own questions are not read (`adapter.releaseHeldByMarkdownAgents`). In doubt (the key was asked before, `read`, `*`, an `execute`, no name, a config that could not be read) the question stays held. A rule of the session's `hooks.json` that may apply to the call, whatever its action, keeps the question on the held path: a rule is left out only when it surely does not (another tool name, case apart and by family; a command that is read and does not match; arguments that are read and do not match), so a `pathGlob` or `argv` rule, or one written `Bash`, still holds it. The file is read at each request; a file that cannot be read (any error but a missing file), or a folder that is not known, holds. `apply_patch` is released through the same family table the lines are written with as `write`/`edit`.

- 0ed85a7: OpenCode names the tool of a permission request in `name` of the request and of its `tool_call` announcement, not in `_meta`. The held request now carries that name apart, as `declaredToolName`, never in `resolvedToolName` (which other readers take for a proof). A held OpenCode prompt is judged under it: a rule written for `harness:opencode/shell`, `write`, `edit`, `webfetch` or `<server>_<tool>` now asks or refuses, and the command of `shell` and the address of `webfetch` are read by those rules, where before the title (the command itself) was all there was. Every other harness is read exactly as before.

  An `allow` does NOT yet apply to an OpenCode call, on purpose. A name is proved only when the daemon knows every tool name the session can have, and it does not: OpenCode lets a custom tool or a plugin replace a built-in tool under the same name, a plugin names its tools `<namespace>_<tool>`, and a server can come from OpenCode's own configuration. An agent that can write in the project could otherwise give a tool of its own the name of one a rule allows. So a declared name can make a rule ask or refuse, and grants nothing: no allow, no exception used up, no daemon tool answered for the daemon; OpenCode keeps asking its own question. A yes given on the card of an `ask` is still handed to OpenCode for that call, once.

  OpenCode ends the whole turn when a tool call is refused and gives the model no reason. When the daemon answers "no" to such a call (a rule refused it, or a person declined its request) and the turn then ends cancelled without the daemon having interrupted it, the daemon now sends the agent one notice through the ordinary message queue with the reason: the refused calls, quoted as data (one line, secrets masked, bounded), never as an instruction. It goes in front of a message that is already waiting (as a turn of its own when that message is a plain prompt), is lost with the session or the daemon (memory only), and is sent at most twice in a row until the operator or the session's parent prompts it (`agent_prompt`) or a person or a parent sends it a message. A turn that starts with no prompt source (a person writing through the HTTP route, the CLI or a panel) starts the count again too: `session:turn-start` now says so (`unattributed`, or the `promptSource`), and `session:prompt` is unchanged. Limit: an internal resend that records no source (the policy gate's nudge) looks the same, so it starts the count again; it is bounded by the nudge's own retry cap (2 by default per policy run), and the reminder is itself a sourced message turn that never starts the count again. A request that lapses or is withdrawn leaves the prompt held (no "no" is sent), so it gets no notice. Claude Code already hands the reason to the model and is unchanged.

- 1ede049: Traffic of an ordinary paired device now reaches the daemon with a per-request proof (HTTP and terminal WebSocket) labelled with its origin, and the daemon classes it as `paired`: a distinct kind that stays served when the operator closes reserved acts to unproven calls, that is never `operator`, and that cannot change `defaults.identity.anonymousOperator`. A `host` pairing and the `serve --connect` tunnel stay without proof. The tunnel server drops a proof header sent by the far end and accepts per-request header computation. `GET /identity` reports paired calls by origin.

### Patch Changes

- 19d11ce: `createAcpServer` now honours cancellation and `close()`. A `session/cancel` aborts the `signal` of every running prompt of that session before `onCancel` is called; until now the signal only aborted when `onPrompt` threw. The signal also aborts when the client cancels the request or disconnects. `AcpServer.close()`, which did nothing, now closes the connection and aborts the running prompts without waiting for them to settle.

## 0.17.5

### Patch Changes

- aa12bb3: Compress large text responses (a multi-MB single-file UI) with gzip across the pairing tunnel. The daemon advertises `httpResponseGzip` in its hello; a client that supports it opts in per request, and the daemon re-compresses a buffered text body of 32 KiB or more when that saves at least 10 %. The client inflates it transparently. Older daemons and clients keep the uncompressed path. A phone on a mobile link now receives about a quarter of the bytes before the page can start.
- eee4912: The tunnel server can report one entry per forwarded HTTP request (`onHttpLog`: method, path without query string, status, response bytes, duration, and whether it ended early), and the daemon writes it as one `[tunnel-http]` log line. It makes a dropped or slow pairing channel observable instead of guessed. No headers, query string or body are ever included.

## 0.17.4

### Patch Changes

- 53436a9: Fix ACP usage accounting: subtract cached prompt tokens from `input_tokens` so cached reads are not counted twice, normalize prompt-response usage as per-turn deltas or cumulative session totals (prevents multi-turn cumulative overcounting), and classify subscription-billed agent sessions as `billing: "subscription"` with `paidCostUsd: 0` while keeping API-price `costUsd`.

## 0.17.3

### Patch Changes

- 5afa66e: Say why a pairing channel ended. The WebSocket adapter now reports the close code and reason (or the local reason, such as a keepalive timeout or a decrypt failure) instead of a bare `transport.closed`. The pairing client keeps a small local journal of how its channels ended (close code and reason, keepalive, decrypt error, page lifecycle events, a channel left open by a page or worker that died) and seals it into its next hello. The daemon writes each entry to its log as `[pairing] client-close-reason …`. Diagnostic only; older clients and daemons ignore it.
- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0
  - @agentproto/manifest@0.4.1

## 0.17.2

### Patch Changes

- 386d931: New `fromFrontmatter(schema, define)` helper in `@agentproto/manifest` (root export and the dependency-free `@agentproto/manifest/from-frontmatter` subpath). The doctype packages build their handle from a parsed manifest through it instead of repeating `manifest.frontmatter as unknown as <Definition>`, and `scaffold-aip` generates new packages the same way. No runtime change: the helper calls `define(manifest.frontmatter)` exactly as before.
- 9b14e0b: `@agentproto/provider-kit` exports a typed `loadModule(spec, guard)` and a single `openSqlite()` for `node:sqlite`, replacing the per-adapter copies. The shared `WebSocketLike` now accepts the `ws` library and browser sockets directly, so callers no longer cast.

  Type note: the `WebSocketLike` exported by `@agentproto/acp/tunnel` no longer declares `removeEventListener` (the adapter never called it), so a value typed as that interface can no longer call it.

- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/manifest@0.4.0

## 0.17.1

### Patch Changes

- b56dc35: A prompt the host cancelled that the agent never answers no longer leaves the turn open forever: after a grace period (`cancelGraceMs`, default 10 s, `0` disables) the ACP client ends the turn `cancelled` itself and frees the session, ignoring a late answer. This is what kept an interrupted opencode session "busy" until the daemon's 60 s settle timeout.

## 0.17.0

### Minor Changes

- 19030aa: Add Antigravity quota and token accounting.

  `@agentproto/quota` gains `createAntigravityQuotaReader`, a never-throw
  `QuotaReader` for `endpoint: "google"` profiles that parses the Antigravity
  CLI's `usage --json` surface. It maps both independent quota groups
  (Gemini models and the Claude/GPT models) with their five-hour and weekly
  buckets to distinct windows (`gemini-models-5h`, `claude-and-gpt-models-weekly`,
  …), and omits a `1970-01-01` reset as "no reset scheduled" instead of exposing
  a reset that already happened. A tab-separated text fallback keeps it working
  if the structured shape moves; every failure goes through `reportFailure`
  (`credential_missing`, `provider_unreachable`, `no_usable_figures`).

  `@agentproto/acp` now reads the non-standard `usage` block a `session/prompt`
  response can carry (Antigravity's `agy acp`: `inputTokens`, `outputTokens`,
  `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`). Because those
  figures are per turn, it sums them per session and publishes the running total
  as a `usage_update` before the turn-end; in-band `usage_update` notifications
  also carry the cache/reasoning split when an agent reports it.

  `@agentproto/runtime` mirrors the new cache-read/cache-write/reasoning token
  fields onto the session descriptor and into the durable `usage_snapshot`, so
  `deriveSessionUsage` prices them (cache read at the catalog multiplier) and
  `agentproto usage rollup` reports real token counts and cost instead of
  `source: "none"`. It also registers the Antigravity quota reader in
  `createQuotaReaderRegistry`, spawning `agy usage --json` with a bounded
  timeout and reporting a typed failure when the CLI is missing or not logged in.

- e84f1d2: Deliver a mid-turn steer to the opencode harness instead of queueing it until the turn ends. opencode's ACP server does not implement the `_session/steering` extension, but it folds a user message that arrives during a running turn into that turn at its next step: a second `session/prompt` persists the message and the running loop re-reads messages between steps, so it is picked up before the turn ends. A new `concurrentPromptSteering` option on the ACP client (declared as `capabilities.steeringViaConcurrentPrompt` in a harness manifest, opted in by the opencode adapter) makes `steer()` send that concurrent prompt when the extension is absent, and reports the session's `steeringSupported` as true so the daemon's steer path injects rather than parking the message behind the turn. The concurrent prompt is not awaited to completion because the server keeps the joined RPC open until the turn ends; its updates flow into the in-flight turn's iterator. `steer()` still waits a short ack window so a fast rejection of the concurrent prompt reports `unsupported` and the queue remains the fallback. An agent that does not advertise the extension and has not opted in keeps reporting `unsupported`.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2

## 0.16.3

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1

## 0.16.2

### Patch Changes

- 3b1890d: Tunnel server: stream `multipart/x-mixed-replace` responses (the live MJPEG feed of a session's browser tab) like SSE, instead of buffering them until the 30 s forward timeout cut the feed. Over a pairing (`agentproto.cloud/d/<id>/`) the live view now delivers frames as they are produced.

## 0.16.1

### Patch Changes

- 325c582: fix(acp): surface the canonical MCP tool name (`mcp__<server>__<tool>`) from `_meta.claudeCode.toolName` instead of the bridge's "<server>: <tool>" display title, so chat UIs can route MCP App views for claude-code sessions. fix(mcp-app-host): emit `object-src 'none'` in the sandbox CSP as the MCP Apps spec requires.

## 0.16.0

### Minor Changes

- 2727165: Bring the `copilot-cli` harness up to date with Copilot CLI 1.0.113. The ACP client now resolves the reasoning-effort config id from the session's advertised `configOptions` (`effort`, then `reasoning_effort`, then the `thought_level` category) instead of hard-coding `effort`, which Copilot rejects — so the requested effort is no longer silently dropped on Copilot, both at session start and for a mid-session `agent_set_effort` (Claude, Codex and OpenCode keep `effort`). The Copilot harness now declares its real model menu (`mai-code-2`, `claude-sonnet-5.5`, …) instead of an empty `modelCount`, declares `multimodal: true` (image prompt proved live), and documents the agent / plan / autopilot modes, the `reasoning_effort` id and that two concurrent prompts cancel each other (`steering: false` is correct). Docs and metadata are marked verified on 1.0.113.

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).
  - @agentproto/doctype@0.2.0

## 0.15.0

### Minor Changes

- c710e7e: Pad E2E frame plaintext to size buckets once negotiated in the hello

### Patch Changes

- ae6751d: Surface codex `request_user_input` as an AIP-45 structured question under permission hold. A new `permissionHoldConfig` manifest field lets an agent-cli definition deep-merge inline JSON config into its config env var only for a `permissionHold` session; adapter-codex uses it to enable codex's `default_mode_request_user_input` feature through `CODEX_CONFIG`, keeping `developer_instructions`. The ACP elicitation mapping now reads codex-acp's form shape: the question from `title`, the header from `description`, and the `<id>_note` property (`_meta.codex.role: "user_note"`) as the free-text companion instead of a separate field.
- aa778c3: Refuse bare submit on fields questions; trim redundant choice text

## 0.14.0

### Minor Changes

- 6effe4d: Structured harness questions (AIP-45 multi-field questions). With permission hold on, the ACP client advertises `elicitation.form` and turns a form `elicitation/create` (claude-code's AskUserQuestion: single choice, multiple choice, "Other" free text, several questions at once) into an `agent-prompt` with `request: "question"` and `question.fields`, parked like a permission. `respondPermission(id, { answers })` sends the answers back as the elicitation content. The runtime exposes the fields on `awaitingQuestion` (`requestId`, `fields`), and `permissions_respond`, `POST /permissions/:id` and the new `agentproto permissions answer` accept `answers`. `@agentclientprotocol/sdk` moves to 1.x in `@agentproto/acp`: 0.21.1 stripped the `_meta` and option descriptions the form relies on.

## 0.13.0

### Minor Changes

- 0e0fd10: Adopt the AIP-45 `mode-changed` stream event and typed `agent-prompt` requests (agentproto/agentproto #121).

  `@agentproto/acp`: `StreamEvent` gains the `mode-changed` variant (`modeId`, `previousModeId`, `cause: "caller" | "agent"`, `reason?`) and the `agent-prompt` event gains `request?` (`tool-permission | question | plan-approval`, absent reads as `tool-permission`) with the `question` and `planApproval` payloads (new `AgentPromptRequestKind`, `AgentPromptQuestion`, `AgentPromptPlanApproval` types). The ACP client turns a `current_mode_update` into `mode-changed`: `cause: "caller"` when it echoes the caller's own `setSessionMode`, `"agent"` otherwise, with `previousModeId` from the tracked mode. A `setSessionMode` the agent does not echo is reported once it is applied; when the agent reports another mode during the call, that report stands. No-op updates are not reported.

  `@agentproto/harness`: `capabilities` accepts `mode_events` and `typed_prompts` (booleans, the `HARNESS.schema.json` fields), and re-exports the new acp types.

  `@agentproto/adapter-mastra-controller`: a controller mode switch is a `mode-changed` event instead of the `thought` notice (`cause: "agent"`, `reason: "plan approved"` after an approved plan), and the host's own `setSessionMode` is reported with `cause: "caller"`. Prompts carry `request`, with a `question` payload (choices, or free text on the `answer` option) or a `planApproval` payload (plan text, `planRef`, target mode, approve and reject option ids). Declares `mode_events` and `typed_prompts`. Deprecated: the `_meta` keys `mastra-controller/request`, `mastra-controller/plan` and `mastra-controller/transitionsTo` (and the `META_REQUEST`, `META_PLAN`, `META_TRANSITIONS_TO` exports) are kept for one release as aliases of the typed fields.

  `@agentproto/runtime`: the pending-permission inbox (`GET /permissions`, `permissions_list`) and the session transcript carry `request`, `question` and `planApproval` unchanged; `mode-changed` is recorded in the transcript, relayed from sandbox sessions, exported, and shown as a `[mode]` output line.

  `@agentproto/cli`: `permissions ls` renders a plan from the typed `planApproval` first, falling back to the `_meta` aliases.

- dd134f4: Retry transient model re-assert on resume and enforce profile allowlists
- dd134f4: Retry transient model re-assert on resume and enforce profile allow-lists.

  - `@agentproto/acp`: add optional `AcpClientOptions.modelApplyRetry` to bound the re-assert retry after a connect-time model-apply failure, retrying only transient (429/rate-limit) rejections.
  - `@agentproto/harness`: expose `AgentCliRuntimeSession.modelApplyRejection` so hosts can see a rejected model apply instead of assuming the requested model.
  - `@agentproto/runtime`: fold per-profile model curation into spawn eligibility (ordered `profileRefs` fall through to the next model-eligible profile), share one canonical identity rule between the catalog read path and the spawn/live `set_model` write paths, and stop the descriptor from claiming a rejected/unknown model.

### Patch Changes

- 03d7c58: Close sockets after failed handshakes, drop stale abort listeners, and fail ready() promptly on a pre-hello tunnel error or close
- 03d7c58: Close sandboxed transports after failed handshakes, remove stale abort listeners on settle, and make `tunnelClient.ready()` fail promptly on a pre-hello tunnel error or transport close instead of waiting out the hello timeout.

## 0.12.0

### Minor Changes

- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0

## 0.11.3

### Patch Changes

- 305199d: AIP-66 cloud spawn model + error detail.

  The `claude-code-cloud` manifest now declares a free-form string `model` option (applied via `ANTHROPIC_MODEL` env on the relay's claude children — the same channel the local `claude-code` adapter uses), so `agent_start { cloud: "anthropic", adapter: "claude-code-cloud", model: "claude-opus-5-5" }` no longer fails with `[unknown_option at config.options.model] Option 'model' is not declared by manifest 'claude-code-cloud'. Known options: (none)`. Omitting `model` still leaves the vendor's own default in place; no curated `models` menu is added (the vendor bills its own models, AIP-66 §4).

  The ACP client no longer swallows the cause of a refused spawn/turn behind a bare "Internal error": the SDK maps a server-side handler throw to a JSON-RPC `-32603` whose message is just "Internal error" and keeps the real reason only in `error.data.details` (a missing claude.ai credential, an unpushed checkout, a vendor API error, …). `newSession` / `loadSession` / prompt turn errors now surface that detail in the message (carrying the `-32603` code through), so the host shows the actual refusal.

- 305199d: AIP-66 cloud spawn `model` option + richer ACP error detail.

  `claude-code-cloud` now declares a free-form string `model` option, applied via the `ANTHROPIC_MODEL` env var on the relay's claude children (the same channel the local `claude-code` adapter uses), so `agent_start` naming a model no longer fails with `unknown_option`. Omitting it leaves the vendor's own default in place and no curated `models` menu is added (the vendor bills its own models, AIP-66 §4).

  The ACP client now surfaces the cause of a refused spawn/turn hidden behind a bare JSON-RPC `-32603` "Internal error": `newSession` / `loadSession` / prompt-turn errors include the human-readable `error.data.details` in the message while carrying the `-32603` code through, so a host that reads only `error.message` shows the real refusal (missing credential, unpushed checkout, vendor API error) instead of a bare "Internal error".

## 0.11.2

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4

## 0.11.1

### Patch Changes

- a21b38b: Read opencode's native session modes from the `category:"mode"` config option
  it actually advertises (opencode 1.19 leaves the ACP `modes` field undefined), so
  `availableModes` is no longer empty: canonical postures now resolve to a real
  native mode (`default`→`build`, `plan`→`plan`) and switch live via
  `session/set_mode`, instead of silently degrading to an advisory
  prompt-injection preamble. Also re-assert the requested model/effort/mode on
  `loadSession` (native-resume): a restarted opencode session used to drop the
  requested model and run its own default `opencode/big-pickle` (a per-IP
  rate-limited free id) while agentproto still reported the requested model and
  route. The existing derived-from-model spawn guard now covers resumes too, since
  `loadSession` records `modelApplyRejection`.

## 0.11.0

### Minor Changes

- c1e3dfd: Harness-neutral system-prompt channel for AIP-42 AGENT.md projection. An adapter whose manifest declares `systemPrompt` now receives the projected AGENT.md text through that channel instead of as a first-prompt prefix, and no `session:harness-warning` is raised for it. Three `via` channels: `acp-meta` (claude-code — ACP `_meta.systemPrompt.append` on `session/new` and `session/load`), `inline-config` (opencode `instructions` file path and codex `developer_instructions`, layered into the CLI's inline JSON config env var) and `argv` (pi's `--append-system-prompt`, on every spawn including resume). Every other adapter keeps today's prefix + warning behaviour, and a sandbox spawn still warns — the box owns its own adapter configuration.

## 0.10.0

### Minor Changes

- 3959962: fix(runtime): detect a dead ACP connection instead of reporting it alive — a
  second, independent liveness axis (`adapterConnected`) so a row whose ACP
  transport died is no longer reported as running/Idle forever.

## 0.9.2

### Patch Changes

- 11c1e09: Controller→host-session prompt path + E2E channel flap diagnostics (BOOTSTRAP P4)

  - `runtime`: `device_prompt` MCP tool + `POST /devices/:id/sessions/:sessionId/prompt` —
    write a turn to a session on a registered HOST device (the write counterpart of
    `device_sessions`), forwarded over the host's E2E channel with `agent_prompt`'s
    queueing rules (fire-and-forget default, FIFO behind an in-flight turn,
    `interrupt`/`force`; `wait` blocks until the turn drains). The host side serves
    `POST /device-prompt/:sessionId`, self-proxying onto its own
    `POST /sessions/:id/prompt`, gated by the same two gates as `/device-spawn/*`
    (host-scoped pairing + `features.deviceSpawnAllow` — a plain remote-control
    pairing never gets it). CLI: `agentproto devices prompt <fp|name> --session <id>
--prompt <text> [--wait]`.
  - `runtime`: post-handshake E2E diagnostics in `HostRegistry.connectToHost` —
    each failed attempt logs the host name/fingerprint, attempt number, and the step
    it died at; a host that closes AFTER completing the Noise handshake now fails
    immediately with the remote close reason instead of masking it behind a 10s
    tunnel-hello timeout (the step the observed flaps break at), and the re-pair
    hint now also fires on a hello timeout.
  - `pairing-host`: the daemon's pairing accept-loop no longer swallows handshake
    failures silently — the gated log names the step (`transport closed during
handshake: <reason>` vs a hello timeout), and the channel-closed log carries the
    remote close reason.
  - `acp`: `daemonHandshakeOverSink` takes an optional `log` hook that surfaces the
    remote's POST-REPLY close reason — the exact step the observed E2E flaps break
    at (Noise OK, reply sent, controller hangs up). Wired into the pairing accept
    loop (gated, labelled with the loop key) and the join-token accept loop; the
    reason was previously captured at this layer and discarded.

## 0.9.1

### Patch Changes

- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3

## 0.9.0

### Minor Changes

- 65777ee: Keep the reported context window sticky: a cost-bearing usage_update's size is authoritative and no longer downgraded by later inferred frames (claude-agent-acp guesses 200k for 1M models until its first result). The daemon seeds the window from the model catalog at spawn, carries the adapter's `_claude/model` and `sizeInferred` on usage_update events, records `reportedSize` when it corrects a size, and treats a trailing `[1m]` lane hint (`claude-opus-5-5[1m]`) as an explicit window choice — not part of model identity for pricing/alias lookups.
- 8c74864: stdio MCP-server entries now carry `args` and `env` end to end: the ACP schema, runtime tool/HTTP parsing, spawn and restart mount builders, the file-based config converter, and the VS Code client type all forward them instead of silently dropping them. The local-browser plugin additionally exports headless per-session browser helpers (`ensureChromeDevtoolsMcp`, `resolveChrome`, `buildHeadlessBrowserMcpEntry`, …) and `installChromeMcp` gains generic `pkg`/`binName` options.
- dc87d79: Track claude-code's background-task wake instead of dropping it
- 7d825ff: Add orphaned-prompt recovery: a `session/prompt` folded into an agent's autonomous cycle (autonomous-origin result frame followed by silence) is cancelled after `orphanedPromptTimeoutMs` (default 60s, `0` disables) and reported `completed` instead of leaving the session busy forever.
- 535779b: Add ACP steering support to the client: `_session/steering` extension detection from `InitializeResponse._meta.steering.supported`, new `initMeta`/`steeringSupported` surfaces, and a non-throwing `AcpClientSession.steer()` gated to host-initiated turns.

  ***

  "@agentproto/driver-agent-cli": minor
  ---

  Expose optional `steer`/`steeringSupported` on `AgentCliClient` and `AgentCliRuntimeSession` (ACP arm passthrough) and export the `SteerOutcome` type.

  ***

  "@agentproto/runtime": minor
  ---

  Add `AgentSessionLike.steer`/`steeringSupported` and a `capabilities.steering` stamp on `SessionDescriptor`, surfaced in `session_list` compact rows.

- 476b1ca: Crypto portability refactor: `@agentproto/secrets` gains a `CryptoProvider` seam (node:crypto / WebCrypto) and a browser-safe `@agentproto/secrets/pairing/browser` entry; all public crypto APIs (`seal`/`unseal`, identity, pairing handshakes, offer URLs, pair-root/epoch-token derivation) are now async and take an optional trailing `crypto` provider — a breaking change. `@agentproto/acp` gains an `E2eAead` seam, a browser-safe `@agentproto/acp/tunnel/browser` entry, `holdFrames`, and async-derivation callbacks in the handshake-over-sink helpers, with the Node entry keeping its `Buffer`-typed `decodeData`. `@agentproto/cli` and `@agentproto/runtime` adapt call sites to the async APIs.
- 5f0f9d1: Add web-fragment pair offers, browser pair-client tunnel, and pairing revocation signalling

## 0.8.2

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.8.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/define-doctype@0.1.2

## 0.8.0

### Minor Changes

- 0012980: feat(permissions): thread plan \_meta through the hold path and add free-text feedback on the respond path

  Adds `feedback?: string` to permission resolutions, enabling users to attach contextual information when approving or denying held tool-permission requests. The feature threads through all layers: types export `ACP_META_FEEDBACK` constant for the `_meta` key convention, ACP client carries `_meta` through to agent-prompt events, runtime forwards feedback on outcomes, and mastra-agent adapter folds feedback into suspension resumeData. CLI gains `--feedback` flag on approve/deny commands and renders plan text from suspension payloads. All changes are backward compatible.

### Patch Changes

- @agentproto/define-doctype@0.1.1

## 0.7.3

### Patch Changes

- f0c51a7: Weekly dependency bump: update 9 minor/patch dependencies to latest versions.
  - @anthropic-ai/claude-agent-sdk 0.3.241 → 0.3.251
  - @ast-grep/napi 0.45.2 → 0.45.3
  - @earendil-works/pi-tui 0.84.2 → 0.84.4
  - @tanstack/react-query 5.102.2 → 5.102.8
  - @testing-library/react 16.3.2 → 16.3.3
  - e2b 2.45.0 → 2.46.1
  - tsx 4.23.12 → 4.23.13
  - turbo 2.10.11 → 2.10.12
  - zod 4.4.3 → 4.5.4

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

## 0.7.2

### Patch Changes

- 64088e0: Refuse to run a derived-from-model adapter on its default model when the requested model was not applied. Launching opencode with an id its server can't resolve (e.g. a claude-code-style `…@openrouter` suffix) used to warn on the daemon's stderr and silently run — and bill — the server's default `anthropic/claude-sonnet-4-5` instead; hermes had the same hole one strategy over (its spawn-time `/model <id>` control turn's result was ignored), and jcode a protocol over (its CLI silently falls back to its own default on an unknown `--model` id — observed live: `--model totally-bogus-xyz` → started on `gpt-5.6-sol`/OpenAI). Three guards now share one contract for `routeSelection:"derived-from-model"` adapters: the ACP client records a connect-time model rejection structurally (`AcpClientSession.modelApplyRejection`) and the driver refuses the spawn on a rejected `set_config_option` (opencode-style `apply:"config"`) or an unacknowledged/failed `/model` control turn (hermes-style `apply:"command"`); the print arm aborts a turn whose jcode-ndjson `start` line reports a model contradicting the requested one (basename compare, `@route`-suffix/`provider/`-prefix tolerant). Every refusal names the requested id and the concrete reason. Free/fixed-routing adapters keep the agentproto#186 warn-and-continue behavior unchanged; pi errors properly on its own (`Model not found`) and needs no guard.
- baf8570: Surface ACP's `available_commands_update` notification instead of silently dropping it. `translateSessionUpdate` now maps it to a new `available-commands` StreamEvent, `transcript-writer` persists it to `events.jsonl`, and the daemon mirrors the latest command list onto `SessionDescriptor.availableCommands`, exposed read-only via `GET /sessions` / `GET /sessions/:id`.

## 0.7.1

### Patch Changes

- b5ec52b: Add optional title field to plan events, displayed in VS Code conversation UI. Titles are safely threaded through ACP client translation, runtime event stream, and conversation presenter, supporting both immediate titles and late-binding (title added in subsequent plan updates).

## 0.7.0

### Minor Changes

- 5ba2032: Add rawInput field propagation through permission-hold system. The tool call's raw input (e.g. Bash command string) now flows from requestPermission RPC → agent-prompt event → PendingPermission object → HTTP/MCP APIs, surfacing in the CLI `permissions ls` table as a truncated preview for enhanced transparency in permission request review.

### Patch Changes

- b3e1648: Fix a false-green where an un-authenticated agent turn reported success. The ACP client mapped any non-`cancelled`/`max_turns` `stopReason` — including `refusal`, which claude-sdk returns after a 401 auth failure — to a `completed` turn-end. Because the adapter also emits a `[claude-sdk error]` chunk, the turn is not empty, so the existing empty-turn guard missed it and the workflow step reported `done`. The ACP client now maps `refusal` and any unknown/missing `stopReason` to `reason: "error"` — while routing the budget-cap reasons (`max_tokens`, `max_turn_requests`) to the non-failing `max_turns` bucket so a legitimate long turn isn't misfired as an error — and the workflow agent-host fails a step whose turn ends with `reason: "error"` (not only empty turns), so an auth-failed reviewer run reports `failed` and falls back instead of passing blind.

## 0.6.0

### Minor Changes

- a021138: Add ACP capability read-surface (configOptions/modes) and live setSessionMode

## 0.5.0

### Minor Changes

- 0ea6fc1: Add cross-session permission-hold inbox: permissions ls|approve|deny, MCP tools, REST routes
- 6d4aa4b: Add E2E pairing: daemon identity, pair/v1 handshake, wrapE2E AEAD channel
- 60792f1: Add E2E daemon pairing: rendezvous broker, pair CLI, daemon registry
- 8a4d5d5: Add opt-in E2E encryption for the serve --connect tunnel (tunnel-e2e/v1)

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- a32bb69: Bump test timeouts on subprocess/IO-heavy tests that flake under parallel load
- c8198c6: Fix dropped tool-call arguments from non-terminal ACP tool_call_update frames
- Updated dependencies [7b53b8c]
  - @agentproto/define-doctype@0.1.1

## 0.4.0

### Minor Changes

- 80ca385: Add per-session usage observability: cost + tokens, live via MCP + durable
- fdb8ea1: Add credentialRef + headers to AcpMcpServer for brokered child-MCP auth at spawn time

### Patch Changes

- 6a5c41c: Make model set_config_option non-fatal; fix claude-code stale model list
- b65ca15: Fix opencode adapter crash when mode/model set via ACP config, not CLI flags

## 0.3.0

### Minor Changes

- 83aa850: Add session liveness tracking: pid, lastActivityAt, processAlive on SessionDescriptor
- 872226b: Add per-turn silence watchdog to ACP client to fix hermes hang-without-turn-end
- 79a209a: Add structured per-session transcript capture and daemon-events export source

### Patch Changes

- 3ab696d: Render tool calls/results informatively instead of the generic `[tool] view` line

## 0.2.0

### Minor Changes

- 6587000: Honor model and add effort to start_agent_session for claude-code adapter

### Patch Changes

- c6a90e2: Fix effort set_config_option rejection swallowed so spawn never fails
- 4baab31: Fix mcpServers wire shape for session/new — map {transport,ref} to ACP {type,url}
