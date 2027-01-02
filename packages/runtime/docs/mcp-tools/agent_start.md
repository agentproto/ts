# agent_start

Spawn a long-running agent CLI (claude-code, hermes, …) on the host. The
session stays alive across multiple turns — call `agent_prompt` to continue
the conversation. Returns the session id + initial descriptor.

This doc holds the field-level detail cut from the tool's schema to keep
`tools/list` cheap. Each schema field description ends with a pointer like
`Details: tool_help {name:"agent_start", topic:"worktree"}` — pass that
`topic` to get just one section, or omit it for the whole doc.

## harness

Harness slug: one of the installed harnesses (`harness_list`; packages
`@agentproto/adapter-*`, e.g. 'claude-code', 'hermes', 'aider'). Omit only
when `presetId` names a saved preset with a harness. Resolution order:
`harness ?? adapter ?? preset.harness ?? preset.adapter`.

## adapter

Deprecated alias of `harness`: same values, and `harness` wins when both are
set. Using it adds a warning to the result's `warnings` (and a
`session:harness-warning` event): "`adapter` is deprecated and will be
removed in the next major of @agentproto/runtime; use `harness`".

## presetId

Saved user spawn preset id from `agentproto preset list`. Its adapter and
decomposed axes are applied first; explicit fields on this call override it.

## workspaceSlug

Workspace slug from `agentproto workspace list`. The daemon resolves it to
an absolute path. Omit to use the `cwd` field or the active workspace.

## cwd

Absolute path to spawn the agent in. Wins over `workspaceSlug` when both are
set — except for a `sandbox` spawn that also names a `workspaceSlug` (below).

**With `resumeSessionId`**, an omitted `cwd` means the folder of the session being
resumed, ahead of `workspaceSlug`; see `resumeSessionId` for the exceptions.

**With `sandbox` + `workspaceSlug`** the workspace's remote is ALWAYS cloned into
the box (checkout under the box home, `wt/<slug>` work branch, git credential
helper + `GIT_TOKEN`/`GH_TOKEN`, delivery/checkpoints), whether or not `cwd` is
set. `cwd` is then read as a working directory INSIDE the box: a relative path
(resolved against the checkout) or an absolute path under the box home. The box
home itself (e.g. `/home/user`, the provider default) means "no preference" and
lands in the checkout. A HOST path (`/Users/…`, `/Volumes/…`, `C:\…`) or a path
outside the box home is ignored: the session starts in the checkout and the
spawn result carries a warning.

**With `sandbox` and `cwd` but NO `workspaceSlug`** the box has no repo clone, no
git token and no delivery branch (a private repo cannot be cloned or pushed and
`gh` is unauthenticated); the spawn result carries a warning saying so. Pass
`workspaceSlug` to get them. A `device:<fp>` target is unchanged: its `cwd` is a
path on the paired machine.

## prompt

Optional initial prompt. The session is spawned and the prompt dispatched
in one shot — equivalent to `start` then `prompt` back-to-back. Skip to
spawn idle.

## label

Free-text label that surfaces in `agent_sessions_list` and the UI — useful
for tagging sessions with a conversation id or operator name.

## mode

Manifest-declared mode id (AIP-45 `modes`) applied at spawn time, BEFORE the
child process starts — e.g. claude-code's 'plan' (read-only: reasons and
proposes but does not edit or run commands), 'accept-edits',
'bypass-permissions'; codex's 'read-only' / 'full-access'; mastracode/
opencode's 'plan' / 'build'. Adapters that don't declare `modes` (e.g.
hermes) reject ANY value here — only pass this for adapters known to
support it. Omit for the adapter's normal interactive mode.

## origin

Source label for this spawn — the calling channel/harness (codex, cowork,
vscode, cron, …). Descriptor-only: groups the session under a source node
in the tree. In-repo callers set it; the mcp-bridge can auto-stamp it from
the host clientInfo.

## parentSessionId

Leave it out; the daemon knows the caller.

Parent-lineage hint: attribute this spawn to a logical parent session so it
nests under that node in the sessions tree instead of appearing as a
depth-0 root. Pass the `id` of the session doing the spawning (e.g. an
agent-to-agent `agent_start`). The child's `depth` is derived from the
parent (parent depth + 1); you don't set it. Ignored when this call arrives
through the scoped orchestrator gateway — that path derives the parent from
its own token, which always wins over this hint. When an attested caller
passes an unknown session id here, the daemon ignores it, keeps the attested
caller as parent, and returns a warning.

## parent

Declared parent for a caller the daemon cannot identify. Claude Code connects
to a static MCP URL, so its tool calls carry no caller identity (identity is
per connection: `?callerSessionId=` or the `x-agentproto-caller-session-id`
header) and a spawn would land as a parentless root. Pass your own address,
`cc:<session_id>` (or a live session id), and the child nests under it, so its
`message_parent` is delivered to that row. Declared, not proven: same trust as
a `replyTo` address, descriptor-only lineage. Refused when the call already
carries an identity (it attaches under that identity automatically), with one
exception: the shared, unverified `claude-desktop` identity that every Claude
Desktop MCP entry carries (`?callerSessionId=claude-desktop`) may declare its own
`cc:<session_id>` (the `session_id` of its hook payload; `cc:<id>` form only),
because that shared row has no hook inbox or socket wake. The child's
`message_parent` and follow digests then reach the declared row. With
`mcp.noCallerIdentity: accept`, an identity-less spawn also records
`meta.anonymous: "claude-code"` and gains no privilege.

## succeeds

Lineage handover: declare THIS new session the SUCCESSOR of another session
(id). The replaced row's LIVE children are re-parented onto the new session
and the new session takes the replaced row's place in the spawn tree - so the
successor can DRIVE those children (`agent_prompt` / `agent_interrupt` /
`agent_kill` / `session_restart`: the session-owner gate keys on
`parentSessionId`) and the children report UP to the successor
(`message_parent` resolves the caller's recorded parent) instead of a row
that is gone.

Use it when a persistent orchestrator ("the brain") is replaced by a NEW
session - a restart, a wallet change, a `continue-fresh` - while its
supervisors and executors stay alive. `session_continue_fresh` performs the
same handover automatically; `succeeds` is the explicit form, for a
successor that is not a continuation of the same conversation.

Who may declare it: the human operator, the replaced session itself (a brain
handing over its own position), or the session that owns the replaced row. A
third party - including one of the children being handed over - is refused
before anything is spawned.

The call's result carries a `lineageHandover` block (`from`, `to`,
`adopted`, `skipped`) and the succession is recorded on both descriptors
(`succeededBy` / `succeeds`) - that record is what authorizes
`session_adopt`.

## attach

Parent-attach control, mirroring `worktree`. By DEFAULT (omitted) a spawn
attaches under the session that made it — the daemon derives that parent
from the trusted caller id, so a supervisor's executors nest instead of
appearing as depth-0 roots, no `parentSessionId` needed. Pass `false` to
launch an INDEPENDENT root (no parent) — the deliberate detached spawn.
`true` forces attach even under an `on-request` daemon policy; `{ parent:
"<id>" }` pins an explicit parent. Ignored when this call arrives through
the scoped orchestrator gateway (the scope token wins). Descriptor-only
lineage: never relaxes a depth-gated worktree/role guard.

## boardId

Task-board pin for the spawned child, stamped onto its descriptor as
`meta.boardId`. The Task ledger resolves the child's default board from
this BEFORE walking `parentSessionId` lineage — so a client spawning
several depth-0 root sessions (no shared lineage) can join them all onto
ONE shared board. An explicit `boardId` passed on a task verb still wins
over this pin. Omit for the lineage-derived `tree:<root>` default.

## taskId

Task this session is spawned for (not `resumeFrom.taskId`, which resumes a
dead session). The new session is recorded on the task (`sessions[]`, and
`meta.taskId` on the session) and claims it through the same CAS as
`task_claim`: the task must have no owner. The task is looked up as the
SPAWNING caller (a root or operator spawn may name a task on a `tree:*`
board), and the task's board is stamped on the child as `meta.boardId`
unless `boardId` is given. Pull requests the session opens are then recorded
on the task (`prs`, see `task_list`).

The answer carries `taskClaim`: `claimed`, or `linked-only` with
`taskClaimReason` when the session is recorded but does not own the task
(`human-owner`, `awaiting-approval`, `hold`, `owned-by-<id>`, `lost-race`, or
`board-unreachable`: the new session could not read the task's board, as
when an operator spawns a root session on a task of a `tree:<other>` board,
so it must not own a task it cannot see or update).
When the task cannot be linked (unknown to the caller, or closed) only
`taskClaimReason: "not linked: …"` is returned. A spawn that reused an
existing session (`deduped: true`) links nothing and answers
`taskClaimReason: "deduped"`. `taskClaim` and `taskClaimReason` are kept
whatever `fields` lists.

## idempotencyKey

Caller-declared 'this is the same logical spawn' token — a PROMISE, not a
guess. A retried agent_start call (e.g. after a slow/lost response) that
repeats the same `idempotencyKey` for the same `adapter`+`cwd` within
~10min of a successful spawn gets that SAME session's descriptor back
instead of forking a second process — the response carries `deduped: true`
and `dedupeSource: "explicit"` so you can tell. Always wins over the
daemon's own derived key (see `dedupe` below) when both would apply.
Omitting this does NOT mean 'spawn unconditionally' — see `dedupe`.

## dedupe

Per-call override for the daemon's `spawn.dedupe` policy — what happens
when NO `idempotencyKey` is supplied. By DEFAULT (`spawn.dedupe: "always"`)
a spawn that carries a `label` gets an IMPLICIT key derived from that label
plus a hash of `prompt`, and dedupes against it exactly like an explicit
key — set `dedupeSource: "implicit"` on the response (alongside `deduped:
true`) so you can tell it wasn't your own promise that matched. A spawn
with no `label` is never touched by this — deliberate parallel fan-out into
one cwd (a real, exercised pattern here) needs no label and stays exactly
as many sessions as you asked for. Pass `dedupe: false` to opt this ONE
spawn out of implicit derivation regardless of policy — the escape hatch,
mirroring `attach: false` / `worktree: false`. `dedupe: true` forces
derivation even under an `"on-request"` daemon policy, mirroring `attach:
true`. Unrelated and NOT covered by this flag: a `worktree` spawn that
lands in a worktree another LIVE session already occupies under the same
`label` is always refused (`dedupeSource: "worktree-cwd"`) — a shared
worktree, unlike a shared plain cwd, is never a legitimate fan-out.

The daemon counts every spawn admission decision in memory, per stage and
outcome (reuse, deny, allow, defer). `GET /spawn-admission` reads them back as
counts only (`total`, `stages`, `dedupeSources`, `codes`, `since`) and resets
on a daemon restart. Each non-allow decision also writes one
`[spawn-admission] stage=... outcome=... code=...` line to the daemon log.

## permissionHold

Start the session in permission-hold mode: every ACP permission request the
agent raises (Write, Bash, …) is SURFACED and HELD in the cross-session
inbox (`permissions_list` / `permissions_respond`) instead of
auto-answered, and the agent blocks until a human/orchestrator approves or
denies it. Default false = today's auto-answer behaviour. ACP adapters
only; others ignore it.

## notifyParent

Event list that opts this spawn into in-band supervisor notices to its
parent (`parentSessionId`, direct or inherited). Accepted values:
`"turn-end"`, `"awaiting-input"`, `"exited"`. A non-empty list always implies
`"exited"` (unexpected-death/crash notifications stay on). Pass `[]` to turn
notifications off, including the default crash notice for an executor with a
parent. Omit to keep the default behavior.

When enabled, the daemon sends a compact daemon-attested message to the
parent: `[child-done] ...` on turn end, `[child-blocked] ...` on
awaiting-input, and `[child-crashed] ...` on unexpected exit. Delivery never
interrupts a busy parent (it is queued as the next turn when needed).

`notifyParentOnCrash` is the legacy crash-only boolean spelling; when both are
provided, `notifyParent` is authoritative.

## notifyParentOnCrash

Legacy crash-only alias for `notifyParent`. `true` opts into the crash/exit
notice; `false` opts out. Prefer `notifyParent` for new callers (see
[`notifyParent`](#notifyparent)).

If THIS session later crashes (adapter process gone between turns), the
parent is told via `[child-crashed] <label/id>: <reason> — <lastError>` —
enqueued immediately if the parent is alive and idle, or queued for its next
turn (never interrupting an in-flight one) if it's busy. Default true for an
`executor` that has a declared or attached parent, false otherwise. The free
external webhook (`notifyUrl`) already fires on any crash regardless of this
flag — this only adds the direct signal into the parent's OWN session.

## sentinel

Set `false` to opt this spawn out of sentinel auto-link (AIP-60 §6): when the
session opens a PR (via `command_execute`'s `gh pr create` stamper, or either
`pr-provenance-reconciler.ts` lane discovering one), the daemon normally
creates a sentinel watching that PR for this session — `match:
github:owner/repo#N` with the default PR type set, `until:
subject_terminal`, `label: auto:pr#N`, `group: <this session id>`, delivered
back to this session at `next-turn` urgency. `sentinel: false` disables that
for this session specifically, regardless of the daemon's
`sentinel.autoWatchPrs` config. Default (unset) = allowed, still subject to
that config default (which itself defaults to `true` only when `local-gh`
(the host's authenticated `gh` CLI) is usable). The auto-created sentinel is
NOT torn down if this session later exits for good — its provider-side watch
keeps running and events park/orphan through the same dead-session path
every sentinel uses; `sentinel_list` / `agentproto sentinel list` still shows
it, filterable by `group: <session id>`.

## allowSharedCwd

Acknowledge that this spawn WILL run in place in a shared working tree.
Two cases: a nested (depth > 0) spawn in its parent's dirty, non-worktree
tree (silences the shared-dirty-cwd warning), and any spawn whose `cwd` is
the primary checkout of a git repo (disables the `worktrees.sharedCheckout`
guard: warn by default, or auto-isolate / reject when the daemon is
configured so). Ignored when `worktree` is passed or for a `sandbox` spawn.
Default false.

## keepAlive

Exempt this session from the idle-reaper: it is never auto-retired for
sitting idle, no matter how long. For a supervisor that legitimately parks
— waiting on a child, waiting on a scheduled wake — idle looks identical to
finished, and the reaper would otherwise pull it out from under you.
Default false = today's behaviour. Toggle later with
`session_set_keepalive`.

## options

Manifest-declared option id → value map (AIP-45 `options`), applied at
spawn time alongside `mode` — e.g. hermes' `skills` (string, prepended
before the subcommand) or a boolean flag appended when true. Each value is
validated against the option's declared `type`/`enum`/`min`/`max`; unknown
ids reject. Adapters that don't declare a given option id reject it.

## skills

Normalized, adapter-agnostic skill ids for this session (e.g.
['agentproto']). Merges with `~/.agentproto/config.json`'s
`defaults.skills` / `defaults.adapters.<slug>.skills` (global < per-adapter
< this field, which REPLACES rather than unions the config defaults when
provided — a deliberate exact set). Folded into `options.skills` using the
resolved adapter's declared shape (e.g. hermes' comma-joined `--skills
a,b`); adapters with no declared `skills` option (e.g. claude-code, which
auto-discovers from `~/.claude/skills`) ignore this — no-op.

## bundles

Capability bundle ids (`bundle_list`) to attach — each expands to its
imported MCPs (mounted as native MCP servers, never via the
`mcp_imported_*` indirection) + skills, and optionally the daemon's own
`/mcp`. REPLACES (not unions) config defaults when set.

## bundleValidation

How an unknown bundle id in `bundles` is handled. `warn` (the default) skips
unknown ids and reports a warning that suggests close valid bundle names
("did you mean ...?") and lists all valid bundles; `strict` refuses the spawn
with error `unknown_bundle` and the list of valid bundle names. When omitted,
`config.json`'s `defaults.spawn.bundleValidation` applies (also `warn` by
default).

## model

Model identifier to pass to the adapter (e.g. 'claude-opus-4-8'). For ACP
adapters (claude-code) applied via session/set_config_option after
newSession — NOT via a CLI flag. Others may ignore it.

## effort

Reasoning effort level (e.g. 'low', 'medium', 'high', 'xhigh', 'max',
'ultracode'). IMPORTANT: effort is calibrated per model — the same label
maps to different compute budgets across models, and defaults differ by
model (Sonnet 4.6 / Opus 4.8 default 'high'; Opus 4.7 default 'xhigh').
'max' and 'ultracode' are session-only. Omit to keep the model's own
default.

## route

Billing route/gateway. This is independent of model and named access
profile.

## access

Named auth profile to bill at initial spawn; resolved from the local
keychain.

Every ref (`profileRef`, each `profileRefs` and `delegateProfileRefs` entry)
may also be an account slot, `slot:<name>`, resolved through config.json
`accountSlots` (slot name -> real profile id) on the host, before the profile
gate and before host auth resolution, so a box receives the credential of the
profile the slot points at now. An unknown slot, or one pointing at a missing
or disabled profile, refuses the spawn with `account_slot_unresolved`; there
is no fallback. A slot can also be an ordered list of accounts
(`accountSlots.<name>` as a list): it resolves to the first account that is
enabled, may run the model and is not exhausted (`account_health_list`); with
every account spent the spawn is refused with `account_slot_exhausted` and
`details.retryAfter`. The descriptor records the real profile in `accessProfile`
(billing is unchanged) and the slot asked for in `accessSlot`. Slots are also
accepted by session presets, harness presets, `turnRetry.fallback[].access`
(resolved when the fallback fires, so a swap made while the session lives is
followed) and `session_restart`. See [`agentproto accounts`](../../../../docs/cli/verbs/accounts.md).

AIP-46 gates these profiles per spawn. Only the profiles the request names
(`access.profileRef` and every `access.profileRefs` entry) are evaluated; a
profile supplied by a preset, an AGENT.md manifest or config is not a
request. The caller may pass on only its own recorded profile plus
`defaults.spawn.sharedProfiles`. `defaults.spawn.profileGate` is `observe`
by default (counts only, visible on `GET /permissions/grants` under
`profileUse`); `enforce` refuses a profile outside that set with
`auth_profile_denied` before any credential is resolved. A root spawn and
any spawn with no trusted caller are never gated. A session with no
recorded profile has an empty set of its own, so under `enforce` it may
name only the shared profiles.

`auth.profile` / `auth.profileRef` are deprecated aliases of
`access.profileRef` (see [`auth`](#auth)); naming two different profiles at
once is refused with `access_profile_conflict`. An unknown key here is
reported in `warnings`; a block with only unknown keys (`access: {profile}`)
is refused with the same code, because no account was named. When this block
names no profile and the spawn therefore bills through the harness default preset,
the spawn result carries a warning saying which preset and profile applied.

## inference

Bind this spawn to a local/LAN inference endpoint instead of a cloud model.
Accepts `{endpoint}`, `{endpoint, model}`, or the shorthand
`{model: "<model>@<device|endpoint>"}`. A registered endpoint is a
local/LAN inference endpoint id (`agentproto llm endpoints list`), or
`"<id>@<device>"` for a paired device's own shared endpoint; a bare model
id pairs with `endpoint`, or use the shorthand `"<model>@<device|endpoint>"`
when `endpoint` is omitted. Runs a fit check (the harness's known
first-request size vs the endpoint's loaded ctx) BEFORE spawning and refuses
with an actionable error on a clear miss (`force` overrides the refusal;
the check still runs and still warns). `headroomPct` is the percentage held
back from the endpoint's loaded ctx for the fit check (default 25). Defaults
`adapter`/`harness` to "pi" when neither is set. Mutually exclusive with
`model`/`route`/`access` — set those directly instead of `inference`, never
both.

## posture

Canonical agent posture (plan, bypass, accept-edits, read-only) or native
harness mode.

## contextProfile

Context intake profile (for example full or lean).

## auth

Deterministic billing-auth mode + EXPLICIT credential for adapters that
declare a subscription login and/or an API-key provider (any other adapter
fails with `unsupported_auth_mode`). EXPLICIT credential selection, not
scrub-by-absence: `mode` picks 'subscription' (default) or 'api-key';
`token`/`apiKey` (matching the resolved mode) is the secret VALUE, merged
against `~/.agentproto/config.json`'s
`defaults.adapters.claude-code.auth` (this field's `mode` wins; the
credential for the resolved mode wins over the matching config field). For
claude-code, 'subscription' SETS CLAUDE_CODE_OAUTH_TOKEN to `token` (a
bearer token minted via `claude setup-token` — bills the Max/Pro
subscription, not API credits) and DELETES ANTHROPIC_API_KEY + the
cloud-provider redirect toggles + ANTHROPIC_BASE_URL. 'api-key' SETS
ANTHROPIC_API_KEY to `apiKey` and DELETES ANTHROPIC_AUTH_TOKEN — the
deliberate 'bill the API' choice. FAILS FAST (refuses the spawn, no
fallback) when the resolved mode has no credential configured anywhere. The
secret is never logged or echoed back — only a fingerprint appears on the
session descriptor / `agent_sessions_list`. Adapters that don't declare
this vocabulary ignore this field entirely. `source: "claude-code-oauth"`
(subscription mode, opt-in) instead reads the bearer FRESH on every spawn
from the local Claude Code login (Keychain / ~/.claude/.credentials.json) —
effectively self-refreshing; an explicit `token` still wins over it.

This block NEVER selects a billing profile. `auth.profile` and
`auth.profileRef` are accepted only as deprecated aliases for
`access.profileRef` (applied when `access.profileRef` is absent) and add a
warning to the spawn result; use `access.profileRef` instead. If
`access.profileRef` and an alias name different profiles, the spawn is
refused with `access_profile_conflict` rather than silently billing one of
them. Any other unknown `auth` key is ignored with a warning — the block
carries credential settings only.

What `auth` asks for is applied or refused, never replaced by another account:

- `mode` plus the matching secret (`subscription` + `token`, or `api-key` +
  `apiKey`), without `source`, outranks the profile of a default preset.
- Any other `token`, `apiKey` or `source` is refused with
  `access_profile_conflict` when a profile pays for the spawn, whether the
  profile comes from `access.profileRef` or from a preset. `source` is a
  credential source such as `claude-code-oauth`, not a profile id.
- `mode` alone must match the profile that pays, or the spawn is refused with
  the same code.
- `provider`, `credentialEnv`, `extraEnv` and `isolateDataHome` have no effect
  next to a profile and are reported in `warnings`.

A child session does not inherit its parent's profile: name it in
`access.profileRef`.

## mcpServers

MCP servers to mount into the spawned agent's session at spawn time.
Forwarded verbatim to `session/new.mcpServers` on the ACP arm — gives the
child agent a host-chosen scoped toolset (e.g. the daemon's own
orchestration gateway so it can spawn + supervise sub-agents). Adapters
that don't model MCP mounting ignore it.

A `transport: "stdio"` entry is command execution: its `ref` is the
command and `args` its argv. `defaults.spawn.stdioMountGate` gates those
entries when a trusted session made the request: the command basename (and
an argv prefix, when the allowlist constrains it) must be admitted by the
same `.agentproto/allowed-commands.json` allowlist `command_execute` uses.
`observe` (default) only counts and warns; `enforce` refuses the spawn with
`stdio_mount_denied` and `details.denied` naming each `{ name, command }`.
Only the entries the request names are evaluated (not preset, manifest,
bundle, config or daemon-injected mounts), and root spawns, external or
unknown callers and sandboxed spawns are never gated. `env` is not
evaluated. Counters are on `GET /permissions/grants` under `stdioMounts`.

A spawn from a session is judged by a proof gate before any other gate. A
scoped orchestrator is `proven` by its scope token; a session on the plain
`/mcp` path is `proven` when the request carried the session token minted
for the session it names, `claimed` when it only named itself, and
`mismatch` when the token names another session. `defaults.identity.
requireProof` (default empty) lists actions that require proof; today only
`"session:spawn"` is evaluated, and a `claimed` caller is refused
`identity_unverified` while a mismatch is refused `identity_mismatch`.
Anonymous loopback callers (the operator), external labels and unknown ids
are never refused, and the list is ignored while `sessionTokens` is `"off"`
(rule 8). Read `GET /identity` `spawnProof` before listing it.

A `mcpServers` entry in the descriptor (or the daemon self-mount) only
means the mount was *requested*: it does not guarantee the child actually
loaded any tools. A client can connect yet end up with 0 tools if the
server's MCP handshake is not one it can use (e.g. a protocol-era mismatch
on `server/discover` / `tools/list`). The daemon watches its own `/mcp` mount
per session: read `session_capabilities` (`mcpServers[].status`, `toolCount`,
`tools`) to see what the harness actually listed, and watch `session_events_poll`
for `mcp:degraded` (a turn ended with the mount never listed, listing zero
tools, or failing).

Each entry's `headers` are static HTTP headers sent with every request to
an `http`/`sse` server (ignored for `stdio`). `credentialRef` resolves a
brokered credential at spawn time into additional headers (typically
`Authorization`) — the secret never lives in env/config, and brokered
headers win on collision with `headers`. `args`/`env` are `stdio`-only
(argv and extra environment for the launched server; ignored for
`http`/`sse`).

## orchestrator

Make this child a SCOPED orchestrator — auto-mount the daemon's own
orchestration MCP tools (start/prompt/wait/poll/output + subtree
list/kill) so it can spawn and supervise its OWN sub-agents. `true` = the
default curated subset; `{ tools: [...] }` narrows it. The daemon mints a
per-child scope-token, injects the scoped sub-gateway URL into the child's
session (alongside any `mcpServers` you pass), and revokes the token when
the session exits. Shell/fs/remote/import/terminal tools are NEVER exposed
this way.

The nested `tools` array is an explicit allowlist — narrows the
orchestration toolset to ⊆ the default subset; names outside the default
are dropped (a child can never widen its own scope). `maxDepth` (default 3,
hard ceiling 8) is the max recursion depth reachable through this child — a
spawn that would exceed it is rejected, and a recursive spawn can only
LOWER the inherited cap, never raise it. `maxChildren` (default 8) is the
max concurrently-alive sub-agents this child may spawn, same
lower-only rule for a recursive spawn.

## notifyUrl

Optional per-session webhook URL. POSTed (fire-and-forget) on this
session's turn-end / awaiting-input / exited events, in addition to any
global notify URL.

## notifySecret

Optional Standard Webhooks secret (`whsec_...`) for `notifyUrl`. When set,
each POST carries `webhook-id` / `webhook-timestamp` / `webhook-signature`
headers (HMAC-SHA256 over `id.timestamp.body`); the receiver verifies them
to confirm the daemon sent it. Omit for the unauthenticated (legacy)
behavior — ignored without `notifyUrl`.

## wait

Block until the spawned session's first turn completes and include the
cleaned output in the response. Default false = return the descriptor
immediately. This blocks for the child's ENTIRE first turn (~40-90s+), not
just the spawn. Needs a `prompt`: without one there is no first turn and
`wait` has no effect.

When the call comes from a session the daemon can wake (and the mount has
`tool_job_get`), a wait that passes the detach threshold (15 s by default)
returns `{ detached: true, jobId, ... }` instead of blocking. The child keeps
running, it is already in `session_list` with `parentSessionId` set to you,
and when its first turn ends you are prompted once with the usual answer
(`id`, `output`, ...) as the job's result. `tool_job_cancel` does NOT stop
the child (it answers `stopped: false`): use `agent_kill` or `agent_interrupt`
with the child's id. A call with `wait: false` is never detached, so it always
answers with the session id. `detach: "never"` keeps the old blocking call.
A client that is not a woken session (external client, a mount outside the
detach wrapper) still blocks for the whole turn.

Batching several `wait: true` calls in one turn that do not detach does NOT
run them in parallel: harnesses that execute tool calls sequentially
serialize them, each wait blocking its slot until its child's turn ends.
For parallel fan-out spawn with `wait: false` (all spawns return in
seconds), then wait on completion separately via `agentproto sessions wait
<id> --until turn-end` (detached/background) or a completion policy via
`policy_attach`.

## maxCostUsd

Hard ceiling on cumulative session cost (USD). The session is stopped at a
turn-end once exceeded.

## costBudget

Windowed cost-budget cap (DISTINCT from `maxCostUsd`). Auto-attaches a
governance policy that trips `policy:failed` when the rolling windowed
spend for `scope` crosses `maxCostUsd`. Never kills the session — it trips
a policy for a supervisor to act on. `window` is a rolling window spec
("5h"/"7d"/"P7D"); `scope` is `session` (this session only) or `profile`
(every session on its auth profile).

## restartPolicy

Opt-in auto-restart policy. When set, an unexpected death (`crashed`
and/or `error`, per `on`) is automatically revived IN PLACE (reusing the
resume machinery — same session id, same conversation) after an
exponential backoff, up to a rolling-window crash-loop cap. Omit for
today's behaviour: a dead session stays dead until a human/orchestrator
prompts or restarts it.

`on` lists which automatic death reasons trigger a restart —
never a clean exit, an operator kill, an idle-reap, a daemon-restart death,
or a cost-budget kill, regardless of this list. `maxRetries` +
`windowMs` form the rolling-window crash-loop cap: give up once
`maxRetries` restarts have fired within `windowMs`. `baseDelayMs` is the
first restart's backoff delay, compounded by `factor` on each subsequent
restart up to the `maxDelayMs` ceiling. `resume` is reserved for a future
explicit resume-vs-fresh-spawn toggle; today's behaviour always revives in
place.

`"sandbox-gone"` is a third `on` value, for sessions that ran inside a
sandbox box (`agent_start.sandbox`): when the BOX itself is gone — lifetime
cap reached, the provider reclaimed it, or it became unreachable past
recovery — an in-place revival is structurally impossible, so a policy
listing `"sandbox-gone"` instead moves the session to a FRESH box: the same
path `session_restart` takes (re-clone the workspace remote, re-check the
recorded `wt/` work branch out, restore the last checkpoint snapshot) after
the same backoff and under the same crash-loop cap. The replacement session
is prompted once to continue the original task from where the pushed work
stops. When the move is blocked (no workspace remote, no tarball checkpoint,
provider missing) the session is left dead with a single `[sandbox-gone]`
notice — never a retry loop.

To opt in once for every box session instead of per spawn, set
`agentproto config set daemon.sandboxGoneRestartDefault true` (off unless
set; applies on daemon restart). A box session spawned with no explicit
`restartPolicy` then gets a policy listing only `"sandbox-gone"` — a session
that passes its own `restartPolicy` keeps it. Turning it on with
`daemon.restartSweepIntervalMs` unset also arms the restart sweep at 30s, so
the scheduled move actually runs.

## turnRetry

Graceful retry of a turn that failed for a TRANSIENT provider reason. ON by
default for executor agents and for sessions that run in a `sandbox` box: a
spawn that names no `turnRetry` gets the default policy (retry on
`rate-limit`, `upstream-5xx` and `no-output-stall`, `maxRetries: 6`, default
backoff). A current model that is itself in the `default-rotation` model list
also rotates by default: `rotateOn` covers all three classes, and `rotate` is
that list minus the current model, filtered by the session's `modelPolicy`, so
a throttled model moves onto another one instead of banging on the same one. A
model outside `default-rotation` gets no default rotate list. Interactive supervisor sessions keep the old opt-in behaviour:
without `turnRetry`, a turn that hits a 429 or a 5xx just stops, as before.

An explicit `turnRetry` wins over the default. Setting it to `null`, or to an
object whose `on` list is empty, disables retrying for the session. When set,
the daemon waits an exponential backoff and then sends the SAME
live session a short continuation prompt:

> Continue where you stopped; the previous turn failed with: <error>

Note the default rotation above only applies when the spawn names its model
explicitly: the default rotation list is built in `agent_start` handling
before default-model resolution, so a spawn that leaves `model` unset never
sees the default rotate list.

Shape: `{ on, action?, maxRetries?, maxMigrations?, baseDelayMs?, factor?, maxDelayMs?, retryAfterToolCalls? }`.
Only `on` is required; the rest default to `action: "retry"`,
`maxRetries: 3`, `maxMigrations: 2`, `baseDelayMs: 5000`, `factor: 2`,
`maxDelayMs: 60000`.

`on` lists the classes to retry. The error text comes from the turn's
in-band error (`lastTurnErrorMessage`), or from the stall watchdog:

- `rate-limit`: HTTP 429, "rate limit", "too many requests",
  "resource exhausted". A provider `retry-after` hint raises the delay (still
  capped by `maxDelayMs`).
- `upstream-5xx`: HTTP 5xx, "overloaded", "bad gateway", "service
  unavailable", "internal server error".
- `no-output-stall`: the stall watchdog flagged a turn that produced nothing
  since its prompt (`no output since prompt — provider retrying?`), for
  example opencode retrying a 429 internally and silently. That turn is still
  running, so the retry interrupts it before re-prompting. Needs the daemon's
  stall watchdog to be on (`turnStallAfterMs`).
- `usage-limit` (opt-in, never in the default set or in `"all"`; also accepted
  as `quota-exhausted`, the AIP-46 `FailureClass` name, resolved to
  `usage-limit`): a provider usage cap ("Free usage limit reached", "usage limit
  exceeded") or an empty wallet ("insufficient balance", HTTP 402). A cap does
  not recover with backoff, so there is NO same-config retry. The session goes
  straight to `rotate` (when configured), then the `fallback` chain; with
  `"action": "migrate"` on a sandbox session it first moves to a fresh box,
  because a new box is a new IP and OpenCode's free tier is capped per IP. On a
  free preset the new box also lands on another configured free account when
  one exists (a slot's next member, or a `fallback` access target): the cap is
  keyed on the account × model pair too, and a fresh box does not guarantee a
  fresh IP.
  With none of those available it gives up (`skipped`), as before. The capped
  model joins the daemon-wide cooldown map, `rotateOn` includes it by default
  once `on` lists it, and each divert books one `turnRetryAttempts`. On a
  sandbox session both `rotate` and the model overlay of `fallback` use the
  restart transition (the box has no live model switch), which re-attaches the
  box with the new model as a NEW session id; the retry attempt and the
  continuation go to that new session. An opted-in usage cap obeys the tool-call rule
  below like every other class: after a side-effecting tool call it is not
  continued, by rotate or fallback, unless `retryAfterToolCalls` is true.
  Without the opt-in a usage cap still walks the `fallback` chain, as it did
  before.

Never retried, whatever `on` says:

- a turn the user (or anything else) interrupted;
- a killed, exited or errored session. That includes the `maxCostUsd` kill. A
  dead process is `restartPolicy`'s job;
- a session with a failed governance policy, such as a tripped `costBudget`;
- auth errors (401/403, a rejected or invalid key: the account is broken, not
  spent) and, unless `usage-limit` is listed in `on`, provider usage caps
  ("usage limit exceeded") and empty wallets (402, "insufficient balance /
  credits / funds / quota", "credit balance is too low": both classify as
  `usage-limit`, an account closed until it resets or is topped up);
- a turn that already made a tool call that is not provably read-only.
  Read-only means a harness read tool (read, grep, glob, ls, find, search,
  webfetch, websearch, todo, think) or a shell command line made only of
  read-only programs (`git status|diff|log|show|rev-parse|ls-remote|...`,
  `cat`, `sed -n`, `grep`/`rg`, `ls`, `head`, `tail`, `wc`, `pwd`, `echo`,
  `cd`, ...) joined by `&&`, `||`, `;` or `|`, with no output redirection to
  a file (`>`, `>>`, `tee`). Anything else, or anything the classifier cannot
  parse (command substitution, subshells, heredocs, loops), counts. The
  continuation could repeat a write or an exec. Set
  `retryAfterToolCalls: true` to retry those turns anyway.

`maxRetries` counts consecutive retries. The counter is exposed on the
descriptor as `turnRetryAttempts` (also `lastTurnRetryAt`, and
`nextTurnRetryAt` while a retry is pending) and resets on the next turn
that completes cleanly. A new prompt, a kill, or a stall that recovers on its
own during the backoff cancels the pending retry. Each transition is emitted
as a `session:turn-retry` event (`scheduled` / `sent` / `cancelled` /
`exhausted` / `skipped` / `migrated` / `migrate-failed`) and stamped as a
`[turn-retry]` notice in the session transcript. Pending retries are
in-memory: a daemon restart drops them.

`action` decides what a matching failure does:

- `"retry"` (the default) — the behaviour above: re-prompt the same live
  session after backoff;
- `"migrate"` — on a SANDBOX session, move it to a fresh box (new IP, same
  work branch, transcript carried over) and re-prompt "continue" there,
  capped by `maxMigrations` consecutive migrations. A free preset's migration
  bills another configured free account when one exists (see `usage-limit`
  above).

The migration cap is counted on the descriptor's `turnMigrations`: it resets
on the same clean turn that resets `turnRetryAttempts`, and it is carried
onto the migrated session (together with `turnRetryAttempts` and the
`turnRetry` policy itself), so a box that keeps getting throttled migrates at
most `maxMigrations` times in total.

A non-sandbox session, a spent cap, or a migration that cannot run (no
orchestrator, no work branch, a refused spawn) all fall back to the normal
retry above, with a `[turn-retry] no migration: …` /
`[turn-retry] did not migrate …` notice; a failed migration leaves the old
session untouched. For `usage-limit` the fallback is not a re-prompt of the
same capped box: it rotates or walks the `fallback` chain instead. Once
`maxRetries` is spent as well there is nothing left to fall back to: the
daemon walks the `fallback` chain when one is configured (a usage cap needs no
retry budget for that), then reports `exhausted` and gives up. The transitions
land as `migrated` (with `migratedTo`) and `migrate-failed` (with
`skipReason`) events.

CLI: `agentproto sessions start --turn-retry all` (or a comma list of
classes, or a JSON object). User presets and harness presets
(`harness_preset_create`) accept the same `turnRetry` field.

### Multi-account slots and the account health breaker

A turn that ends in an account cap (`usage-limit`, an empty wallet included)
closes the account it was billed to in `~/.agentproto/account-health.json`
(`until` from the provider's own message, a quota reader, or a 30 min / 2 h / 6 h
/ 24 h strike backoff; `account_health_list`, `account_health_clear`, `agentproto
accounts health`). When the session sits on a slot, the daemon first
restarts it, with context, on the next account of the same slot and model, before
`rotate` and before the `fallback` list.

### Protecting automatic access changes

Set `turnRetry.protectAutomaticAccess: true` on a launch or preset. Automatic
pool changes, fallback transitions and rotation restarts require a verified
subscription or a current approval for the selected access. A held transition
emits `session:turn-retry` with phase `access-pending` and an `accessChange`
object. Its `approvalTarget` identifies the selected access and its billing kind.
An exact `allow` for that target in the owner's sealed approval rules grants
pre-approval. Remove the rule using the same approval rules flow to withdraw it.

### Rotating to another model

A 429 is often per model per IP, so retrying the SAME model
usually fails again. Add `rotate` to move the session onto the next model
instead:

```json
{ "on": ["rate-limit", "no-output-stall"],
  "rotate": [{ "model": "opencode/deepseek-v4.1-flash-free" }, { "model": "opencode/big-pickle" }],
  "rotateOn": ["rate-limit", "no-output-stall"], "cooldownMs": 600000 }
```

- `rotate`: ordered fallback targets `{ model, profileRef? }` (max 16).
- `rotateOn`: classes that rotate, default `rate-limit` + `no-output-stall`.
  Add `upstream-5xx` to rotate on those too. Other retried classes keep
  retrying the same model.
- `cooldownMs`: how long a rate-limited model is skipped when the error has no
  retry-after hint. Default 10 min.

When a retry fires for a rotating class, the daemon takes the first target
that is not cooling down and is eligible, switches the live session to it (the
same path as `agent_set_model`), and only then sends the continuation prompt.
For a `no-output-stall` it interrupts the stuck turn first, then switches, then
continues. The descriptor's `model` reflects the new model, the transcript gets
`[turn-retry] rotating model A → B (class)`, and the `session:turn-retry`
event has `phase: "rotated"` with `fromModel` / `toModel`.

Cooldowns are daemon-wide: a model that rate-limits one session is skipped by
rotation for every session until the cooldown expires. A retry-after hint wins
over `cooldownMs`. They are read-only via `daemon_health` (`modelCooldowns`)
and `GET /health`, and are in-memory (a daemon restart clears them). They are
learned from every session whose policy rotates, including executor sessions
that use the default policy.

A target is skipped, with the reason in the notice, when it:

- is the current model, or is cooling down;
- is not in the session profile's `models` allow-list, or fails the spawn
  eligibility checks (adapter capability, wallet/route);
- is refused by the session's `modelPolicy` (see `modelPolicy`);
- names a `profileRef` different from the session's current profile. v1
  rotates within the current profile only; switching profile needs a
  restart-with-override, which mints a new session id.

If no target is eligible, the retry falls back to the SAME model after the
backoff, and the notice says `no rotation target available (…)`.

A session with a `modelPolicy` has every `rotate` target checked against it:
`agent_start` rejects a list with a refused id (`turn_retry_rotate_invalid`),
and runtime rotation never selects one. A session without a policy may rotate
onto any model its account allows.

## modelPolicy

Model rules for this session, over model-list ids (see the `model_list_*`
tools): `{ "allow": ["zero-cost"], "block": ["my-banned"] }`. Both keys are
optional lists of list ids.

- `block`: a model in any blocked list is refused. Block always wins.
- `allow`: when present, a model outside every allowed list is refused,
  uncataloged ids included. An empty `allow` permits nothing.
- A list id that does not exist is a refusal (`unknown_list`), never ignored —
  even when the spawn names no `model`.
- An `allow` policy needs a model to check: a spawn with no resolvable model
  (an omitted `model`, or a sandbox spawn that lets the box choose) is refused
  (`model_unresolved`), never silently allowed. A `block`-only policy has no
  such requirement.

The policy is stored on the session and enforced at spawn (explicit `model`
included; refusal is `model_policy_refused`), on a live model switch
(`agent_set_model` answers `{applied:false, reason:"policy:<code>: ..."}`; a
cross-route switch still answers `requires-restart` first), on
`session_restart` when the model changes, and on every `turnRetry.rotate`
target. Omit it for no restriction: the session may use any model its account
allows.

## contextContinuity

Legacy alias of `contextSettings` (AIP-70 section 4). Context policy for this
session: controls warning, opportunistic compaction, fresh-continuation, and
hard-stop thresholds. Resolved from global → per-adapter → explicit override,
key by key.

Every step that discards conversation context writes a checkpoint (goal,
plan, decisions, changed files, tests, errors, risks, next step) first: a
`/compact` or `/compress` prompt, the runtime's own auto-compaction, and the
context hard stop. If the checkpoint can't be written, compaction is refused
(the hard stop still happens, with a loud warning).

`hardStopAtPct` is a trigger, not a wall. At the floor the runtime
auto-compacts the session (checkpoint, then `/compact`, or `/compress` on
hermes) while incoming prompts wait with a retryable "mid-turn" error. If
compaction does not bring the window below the floor it continues the session
fresh, and only when neither works does it stop the session. Autonomous turns
evaluate the policy at turn end. Each outcome (`compacted` / `continued` /
`hard-stopped`) is announced in the transcript and as a
`session:context-rescue` event.

`compactRequiresOperator: true` reserves compaction to the operator: a
compaction prompt attributed to a session (`agent_prompt`, `session_compact`,
or the session itself) is refused; only an operator-originated prompt (HTTP,
CLI, UI) can compact. Default off.

`autoCompactAtTokens` is the ABSOLUTE counterpart of the percent thresholds
above: when an idle session's context reaches this many tokens, the runtime
compacts it at the turn boundary (checkpoint first, then `/compact`, the
same path `session_compact` uses). A short resume prompt follows ONLY when
the session really had work in progress when it was compacted (a background
task outstanding, a tool call still unanswered or a parked permission
request, an unanswered prompt, or a last turn that ended on an error, a
cancellation or an interruption); an idle session that was simply done gets
its context freed and nothing else. The session title and the checkpoint's
goal are never the trigger (the goal falls back to the title, so a
goal-based rule fired on essentially every session). The compaction carries
the path of the full transcript and a reminder that `transcript_search` /
`transcript_read` exist, so the session can look up anything the summary
dropped: on the compact command itself for a harness whose command takes an
argument (claude-code), otherwise as a one-line note riding along with the
next prompt the session receives (never a turn of its own). An
explicit value is absolute and window-independent. Unset, the threshold is
`max(150000, warnAtPct% of the context window)`: 150000 on a 200k window,
550000 on a 1M window, so a large window never compacts at 15%. Clamped to
600000 max, `0` disables. The
continuity mode does not gate it (like the hard-stop floor, it is a safety
guard, not a nudge).

`compactHandoffTurn: true` has a `/compact` or `/compress` prompt ask the
live session for a handoff turn (its own goal, decisions, risks) before the
checkpoint is built, then the harness's native compaction runs on the same
session. Default off: the checkpoint is extracted from the transcript alone,
with no billed model turn before compaction. The context-rescue path never
asks, and explicit handoffs (`session_checkpoint`, `session_continue_fresh`)
are unaffected.

`coldWakeGuard: { mode, atPct, idleMinutes }` guards against a cold-cache
replay. With `mode: "auto"`, an HTTP-route prompt that reaches an idle session whose
context is at or above `atPct` (default 50) and which has been idle for more
than `idleMinutes` (default 60) makes the daemon checkpoint the session and
deliver the prompt to a fresh continuation (the continue-fresh path: label,
parent, posture, agent identity carry over, and the same rapid-continuation
cap applies; when the cap refuses, the prompt stays on the session and the
guard stops trying on it). Never
applied to a busy session. Applies only to plain-text prompts received on the
HTTP prompt route (`POST /sessions/:id/prompt`), whose caller follows
`continuedTo`; `agent_prompt`, `message_send` and every other in-daemon caller
always run on the session they name. Default `mode: "off"`.

## contextSettings

The AIP-46 name of the context-settings block. Its keys are exactly those
described under [contextContinuity](#contextcontinuity): `mode`, the percent
bands (`warnAtPct`, `compactAtPct`, `continueFreshAtPct`, `hardStopAtPct`),
`autoCompactAtTokens`, `compactRequiresOperator`, `compactHandoffTurn`, `coldWakeGuard`,
`handoffAtQuotaRemaining`, and the checkpoint sections.

Each setting is its own axis: the block layers over the daemon, adapter and
request, and the highest layer that sets a key wins for that key. A request
that sets only `autoCompactAtTokens` keeps the daemon block's
`hardStopAtPct`. When both names appear in the same layer, `contextSettings`
wins over `contextContinuity` key by key. `contextContinuity` remains a
working alias of the whole block.

Layering can combine two blocks that are each valid alone into a conflicting
one (a request's `continueFreshAtPct: 78` under a daemon `compactAtPct: 80`).
The spawn then fails with `invalid_context_settings` (HTTP 400), and the
message names the layer that sets each percent band. `POST
/sessions/:id/restart` takes the block under either name and overlays it, key
by key, on the session's prior policy.

## role

Deprecated alias of `agent`. Spawn-time role gating whether this child may
itself delegate (spawn/drive further children) and, if it can, which roles IT
may in turn spawn.
Built-ins: 'executor' = leaf, cannot delegate — `orchestrator` is ignored
and `agent_start`/`agent_prompt` are stripped from its default toolset,
regardless of `promptAppend`. 'supervisor' = may delegate (today's default
behaviour). Custom roles installed as role packs (see `role_list`) resolve
the same way. A spawn made THROUGH an orchestrator is additionally gated by
the privilege lattice: the calling role may only spawn a role allowlisted
in its `spawnableRoles`, or — open mode, the default — at or below its own
`level` (never something MORE privileged than itself). Omit `role` (and
`agent`) to bind `defaults.spawn.defaultAgent.root` below the depth cutoff
(default `supervisor`) or `.nested` at or above it (default `executor`); the
cutoff is `defaultRoleDepthCutoff` in config.json's `defaults` block
(deprecated, removed with `role` in `@agentproto/runtime` 6.0.0).

## allowPromptFrom

Session ids allowed to drive the new session through the daemon's drive
tools (`agent_prompt`, `agent_interrupt`, `agent_kill`, `session_restart`,
`session_continue_fresh`), or `["any"]` to allow any caller session; entries
of the form `label:<exact label>` or `label:<prefix>*` grant a ROOT caller
session (no parent) whose operator-assigned label matches — normally the label
stamped when the human operator spawned it with `agent_start` (the operator
may re-stamp it later with `agent_set_operator_label`); renaming a session
never changes it. A label an owner stamps on a child never matches (see
`agent_set_operator_label`). By
default the session may only be driven by its OWNER — the caller that
spawned it — one of its ancestors in the spawn tree (a grandparent or
orchestrator root keeps its existing subtree authority), and the human
operator (a client with no caller session); any other agent session is
refused by the daemon regardless of what tools its client lists. Change the
list later with `agent_set_prompt_policy` (session ids or `label:` entries
in/out, or an empty
array to reset): only the session itself, its owner, and the operator may.
`any` never widens what a caller's own role allows the daemon to do.

Default for a Claude Desktop supervisor: when the spawn comes from the shared
`claude-desktop` identity, declares `parent: "cc:<id>"` and leaves
`allowPromptFrom` unset, the daemon records `["claude-desktop"]` for the child.
The declared `cc:<id>` is the child's recorded owner, but a Desktop MCP call
always arrives as `claude-desktop`, so without this the supervisor could not
`agent_kill` or `agent_prompt` its own children. Any Desktop chat on that shared
identity can then drive the child (trusted single-operator setup). An explicit
`allowPromptFrom` is never touched; pass `[]` to opt out. The grant is not
added for verified identities, an identity-less caller, or a Desktop spawn
without a declared parent, and it does not let `claude-desktop` edit the list
with `agent_set_prompt_policy`.

A `label:` entry only matches a caller that already has an `operatorLabel`.
That label is normally stamped at the fresh root spawn named above and then
carried forward automatically on every later `session_restart` /
`session_continue_fresh` — but a lineage that has lived by resume/continue-
fresh since before it ever got one never had a label to carry. The human
operator may stamp it directly on the live session with
`agent_set_operator_label`, no restart required.

Same trust note as the rest of the daemon: the gate is keyed on the
`?callerSessionId=` identity the session's own mount carries — the same
daemon-trusted caller identity every other MCP tool already keys on, not an
independent proof of the calling process.

## promptAppend

One-off runtime text layered ON TOP of the resolved role's disposition and
prepended to `prompt` — it specializes the disposition, it cannot replace
it, and it cannot re-open the tool gate (an executor asked to 'delegate
anyway' via this field still has no delegation tools).

## deferredTools

Override deferred/lazy MCP tool loading for this spawn's daemon self-mount:
`true` hides every tool outside a small always-on set from `tools/list`
(still fully callable — use `tool_search` to look up a hidden tool's schema
by keyword before calling it, and `tool_call` to call it from a client that
refuses an unlisted name), `false` keeps the full eager surface. Only the
loading strategy changes; no tool is removed.

Resolution order (first with an opinion wins): this field > the mount's own
`?deferred=1|0` (caller-supplied `mcpServers` entries) > a harness that
defers MCP tools natively (manifest `capabilities.nativeToolSearch`, today
claude-code ⇒ eager, so the daemon doesn't stack a second deferral layer on
top of the harness's own `ToolSearch`) > a harness that cannot drive
deferred discovery (manifest `capabilities.deferredToolDiscovery`
absent/false ⇒ eager: it validates tool calls against its own last
`tools/list`, so a hidden tool is rejected client-side before the call
reaches the gateway; mastracode and pi declare it) > the resolved role's
default ('executor' defaults ON, 'supervisor' has no opinion) > the
daemon's boot-time `defaults.mcp.deferredTools` config.

## browser

`"headless"` gives the spawned agent its own isolated headless Chrome
(1440x900, temporary profile) as a per-session `browser` MCP server
(chrome-devtools-mcp: navigate_page, take_screenshot, evaluate_script,
click, list_console_messages, …), torn down with the session (`true` =
`"headless"`). Works for any adapter that mounts stdio MCP servers; runs
inside the session's `commandSandbox` (`strict` ⇒ file:// only). `false` =
none. Omit to use the role / preset / `defaults.spawn.browser` default
(off). Not supported with `sandbox`.

## trace

Emit Langfuse observability traces for this session (prompt/completion +
tool spans + tokens/cost). Off by default; requires langfuse eval-reporter
creds configured.

## sandbox

Run this session inside a sandbox instead of on the host — pass a provider
slug (see `list_sandbox_providers`) or an inline AIP-36 SandboxDefinition
object. The daemon boots the sandbox, spawns `adapter` on the box's OWN
torn down. Omit to run locally (default). Pass an inline spec with `reuse:
"<sandboxId>"` (from a prior session's `sandboxId`) to reconnect to an
existing box instead — by default such a box is PAUSED (not killed) on
session close so it stays reusable; set `lifecycle.destroy_on` to always
kill it.

When a spawn ATTACHES to a box another session may already be using
(`reuse`, non-device, with a workspace), the per-workspace clone at
`<home>/<workspaceSlug>` stays the first session's checkout and the
attaching session gets its OWN git worktree of that clone at
`<home>/.worktrees/<workspaceSlug>/<branchSlug>` (same branch precedence as
a fresh-box checkout: an existing worktree of the branch → the pushed
`origin/<branch>` → cut from the resolved base). Concurrent workspace setup
on the shared clone is flock-serialized. On detach (box still shared), the
session's final delivery (checkpoint + push) runs first, then its worktree
is removed through the box (only when the push landed and the tree is
clean — any uncommitted/unpushed work keeps the worktree and says so). A
session alone on a fresh box is not affected: it lives directly in
`<home>/<workspaceSlug>` as before, and the box teardown takes that
checkout with it.

DO NOT CONFUSE with `commandSandbox` below — this field boots a WHOLE
SEPARATE machine/box; `commandSandbox` confines THIS host's own spawn argv
in place. The two are independent and combine (or not) freely;
`commandSandbox` is ignored for a `sandbox` spawn (the box's own daemon
would need to apply it).

## cloud

Spawn a MANAGED CLOUD agent (AIP-66) instead of a local one: pass a vendor
slug (`"anthropic"`) and the VENDOR owns the machine and the harness — the
host spawns nothing locally and relays through the vendor's cloud adapter
(`cloud: "anthropic"` resolves `adapter` to `claude-code-cloud`, harness
`claude-code`), so `adapter`/`harness` may be omitted. An explicit one must
name one of the vendor's harnesses or its relay adapter, else the spawn is
refused with `cloud_spawn_refused` naming the allowed ones; an unknown
vendor slug is refused too — never mapped to a default.

DISTINCT from `sandbox` (a host-booted box); mutually exclusive with it
and with every field the vendor can never apply (`worktree`,
`commandSandbox`, `mcpServers`, `daemonMount`, `bundles`, `browser`,
`appServe`, `inference`) — each is refused BY NAME (`cloud_spawn_refused`,
`details.field`), never silently dropped, and always before any side
effect.

The vendor session id is learned after the first prompt and persisted on
the descriptor as `meta.cloud = { vendor, sessionId, url }`; a later
restart or `resumeSessionId` re-attach resumes the VENDOR's own session
(AIP-66 §5) rather than starting a new one. No credential is ever carried
through `cloud`, `meta.cloud` or the relay's side file (AIP-66 §8).

`model` applies: the relay sets it as `ANTHROPIC_MODEL` and the cloud runs
that model (omit it for the vendor default). The ACCOUNT does not follow
`access`: the spawn skips `access.profileRef`, account slots and the harness
default preset, and the session runs on the daemon user's claude.ai login. A
`claude setup-token` credential cannot create cloud sessions (403, scope
`user:inference` only); it takes a full `claude auth login`.

## appServe

Serve an agentproto app's UI from INSIDE the sandbox box and return its
public URL. Requires `sandbox` (rejected otherwise). The box daemon
installs the app (`app_install` on the in-box `dir`), launches `agentproto
app serve --host 0.0.0.0 --port <port>` detached through the box's
`command_execute`, and the spawn result + descriptor carry `appServe: {
appId, dir, port, url, ready }` — `url` is the provider-resolved public URL
for the served UI (the port is also added to the spec's `extraPorts` and
echoed in `sandboxPorts`).

That URL is public, so the in-box server is started with an access token
(`app serve --access-token-file`): the page loads without a credential, but tool
calls and uploads need the token. `appServe.entryUrl` is `url` with the token
(`?t=`), which a first visit trades for a cookie. It is a secret: share it like
a password. The spawn fails closed, and stops the server, if the box's
`agentproto` is too old to enforce the token (an unauthenticated tool call is
probed and must answer 401).

## commandSandbox

OS-level process confinement (macOS Seatbelt / Linux bubblewrap) for the
adapter's OWN spawned process on THIS host — NOT the `sandbox` field above,
which boots an entirely separate remote box. This wraps the exact argv
`adapter` spawns as (e.g. `claude`, `npx @agentclientprotocol/claude-agent-acp`)
so its process tree is denied filesystem access outside the session's `cwd`
— confinement an ACP permission seam can never provide, since it only sees
tool calls the adapter chooses to report, not what an in-process Bash
actually touches. `"off"` (default when omitted AND no
`.agentproto/command-sandbox.json` sets an `adapterSpawn.mode`) =
unconfined, unchanged behaviour. `"workspace"` = deny reads/writes to
$HOME outside the workspace (protects ~/.ssh, ~/.aws, credentials, …);
network stays allowed. `"strict"` = `"workspace"` + deny all network. A
workspace can set this same axis persistently via the `adapterSpawn` key of
`.agentproto/command-sandbox.json` (a DISTINCT key from the top-level
`mode` that key file also carries for `command_execute` — the two are never
shared; misconfiguring the whole-session adapter jail is a bigger blast
radius than misconfiguring one shell command) — this param, when set,
overrides that file. Ignored for a `sandbox` spawn. `"workspace"`/`"strict"`
with no backend installed for this platform (macOS needs `sandbox-exec`,
Linux needs `bwrap`) FAILS the spawn rather than silently running
unconfined.

## commandSandboxWrites

`"workspace"` limits what the confined adapter process may WRITE to the
session's `cwd`, the grants the daemon adds for the adapter to start (toolchain
caches, its isolated config dir) and the OS scratch dirs (`/tmp`, the per-user
temp dir). Without it, `commandSandbox: "workspace"` only closes `$HOME` on
macOS and the process can still write anywhere else (another volume, a checkout
elsewhere); Linux already shows only the bound paths. Reads outside `$HOME` do
not change. Off by default: a session whose caches or tools live on another
volume (a pnpm store, npx or node installs) would stop working, so turn it on
per session. Needs an effective `commandSandbox` of `"workspace"` or `"strict"`:
with `"off"`, with no mode at all, with `sandbox` or `cloud`, or for an adapter
that cannot apply the limit (one that does not wrap its own process through the
OS sandbox), the spawn is REFUSED, never run without the scope. It cannot be set or cleared from
`.agentproto/command-sandbox.json`, and it survives `session_restart`,
`session_continue_fresh` and lazy resume. To know it is applied, read
`commandSandboxWrites: "workspace"` on the returned session descriptor; a
daemon too old to know the field leaves it absent.

## commandSandboxUnreadable

A list of absolute paths (or `~/…`) the confined adapter process may neither
read nor write, whatever else would open them: the built-in toolchain reads
(`~/Library/Keychains`, `~/.config/gh`, which let a confined session use the
machine's git and GitHub credentials), the adapter's own grants and the extra
read paths. It is the last rule of the profile. Off by default: nothing changes
for a session that does not ask. Needs an effective `commandSandbox` of
`"workspace"` or `"strict"`; with `"off"`, no mode at all, `sandbox`, `cloud`,
or an adapter that cannot apply it, the spawn is REFUSED, never run without the
closure. Both a path and its symlink target are closed. A path that does not
exist at launch: on macOS it is denied by path, so a file created there later is
denied too; on Linux a missing path is not mounted over. Outside every writable
bind it is simply not visible to the process, but a missing path INSIDE a
writable zone (the workspace or an extra write path) can be created by the
session and is then readable and writable: the closure is not applied there, so
close an existing path instead. Cannot be set or cleared from `.agentproto/command-sandbox.json`;
carried across `session_restart`, `session_continue_fresh` and lazy resume.
Read `commandSandboxUnreadable` on the returned session descriptor to know it
is applied; a daemon too old to know the field leaves it absent.

## worktree

Isolate this session in its OWN git worktree instead of spawning directly
in `cwd` — so a parallel agent can't collide on the working tree. `true`
provisions a worktree on a fresh branch `wt/<slug>` cut from origin/main
(slug auto-minted from `label`); pass `{ slug, base, async }` to pin either,
or opt into an early return (see `async` below). The daemon boots the
worktree (git worktree add + the repo's agentproto.json setup hooks) and
spawns `adapter` THERE; the session's cwd, and every path it edits, live
inside the worktree. Honoured only for a ROOT spawn (a spawn made THROUGH
an orchestrator inherits its parent's tree — no second worktree; an
EXPLICIT `worktree` on such a nested spawn is REJECTED, not silently
ignored — use `sandbox` to isolate a child) and only when `cwd` is inside a
git repo (nothing to isolate otherwise ⇒ spawns plain, no error). The
daemon's `worktrees.isolation` policy may force this ON for every root
spawn (`always`) or OFF (`never`, which REJECTS an explicit `worktree`).
Ignored for a `sandbox` spawn (the box already isolates). The worktree is
NOT auto-removed on session close — it holds the agent's work; tear it down
with `agentproto worktree rm|archive|gc`.

`slug` pins the worktree's slug (names its branch `wt/<slug>` and its
directory) — omit to auto-mint a collision-free one from the label. `base`
is the git ref the branch is cut from (default 'origin/main'). `async`
returns a real, registered session as soon as it's minted (status
"starting") instead of blocking `agent_start`'s response on `git worktree
add` + the repo's setup hooks, which can run minutes — provisioning + the
driver spawn continue in the background; poll the session's `status`
(flips to "running" on success, "error" with a readable `lastError` on
failure — it never sits in "starting" forever). Any `prompt` is held and
dispatched only once the tree and the driver session both exist.
Incompatible with `wait` (there is no first-turn output to block on yet) —
combining the two is rejected. Defaults to true for any spawn that
provisions a worktree, UNLESS this call also sets `wait` (which falls back
to the old synchronous path instead of conflicting). Pass `false`
explicitly to force the old blocking ok/fail contract even without `wait`.

## sandboxCheckpoint

Per-spawn override of the sandbox checkpoint safety net — only meaningful
for a `sandbox` spawn that also has a workspace-remote delivery target
(`workspaceSlug` + `worktree`, so there's a branch to checkpoint). The
daemon force-pushes a snapshot of uncommitted work to a side ref
(`agentproto-checkpoint/<branch>` by default) at every turn end and once
more at teardown, so work is never lost to a box that dies abruptly — see
`defaults.sandbox.checkpoint` in config.json for the daemon-wide default
this overrides.

`false` disables checkpointing entirely for this spawn (teardown still
delivers the branch itself — pushes committed commits — it just stops
rescuing uncommitted work). An object overrides individual knobs over the
global default: `enabled` (master switch), `on` (`["turn-end", "teardown",
"interval"]` — which triggers take a checkpoint; `"turn-end"` controls the
per-turn hook, `"interval"` the periodic timer so a turn longer than the
box lifetime is still checkpointed mid-flight, `"teardown"` controls
whether the teardown delivery snapshots uncommitted work or only counts
it), `refPrefix` (remote branch namespace the snapshot lands under —
changing this only affects a FUTURE checkpoint), `minIntervalMs` /
`intervalMs` (periodic checkpoint spacing, default 3 minutes; `intervalMs`
wins when both are set; `0` disables the timer AND the turn-end hook even
when `on` includes `"turn-end"`, the legacy off-switch), `timeoutMs`
(per-checkpoint wall-clock budget).

## preflight

Probe ids run against the booted `sandbox` box BEFORE the agent starts, in
order (e.g. `["model-answers"]`). Requires `sandbox`; ignored otherwise.
Each probe answers `ok`, `ko` or `unknown`:

- `model-answers`: runs a one-line prompt through the session's harness
  inside the box (opencode: `opencode run -m <model> "reply ok"`) with a 90 s
  hard timeout. A usage cap, rate limit, 5xx or auth refusal is `ko`, with the
  same error class a live turn would get. On a zero exit with an answer, only
  a usage cap printed in the output counts (an answer that merely mentions
  "unauthorized" or "rate limit" is `ok`). A timeout, a missing binary, an
  adapter with no known one-line command, or an unclassified failure is
  `unknown`.

The probe runs before the box's credentials arrive (they reach the box through
its own `agent_start`, not its environment), so a spawn that carries `auth` is
not probed: it is skipped with a warning rather than judged unauthenticated.
The exception is a free preset (a zero-cost model): it can answer without a
credential, so `model-answers` still runs for an authenticated spawn on one.
Zero list price is only a hint, though -- a zero-priced route can still be
keyed -- so an `auth` refusal from that probe is reported as inconclusive on a
credentialed spawn (the spawn proceeds, with a warning) instead of failing the
placement. The usage-limit and rate-limit classes it exists for stay fatal.
Credentials already in the box environment (`env.passthrough`) are visible to
it. Duplicate ids run once. Each probe command is bounded by the probe's
budget, and once a probe is over (timeout included) the box refuses further
commands from it. Box output in `probeDetail` and `warnings` is redacted of
bearer tokens, `key=value` secrets and long opaque strings before it leaves
the daemon.

`ko` destroys the box (a reused box is paused instead, a box other sessions
are attached to is left alone) and fails the spawn with
`sandbox_preflight_failed`: `probe`, `errorClass`, `probeDetail`, `provider`,
`sandboxId`, `egressIp` when the provider brokered one, and the `outcomes` of
every probe that ran. `unknown` never blocks the spawn; it is reported in the
spawn `warnings`. An id no probe is registered under is refused up front with
`sandbox_preflight_invalid`, before any box boots. Why: OpenCode's free tier is
capped per source IP, so a box on an exhausted egress address only finds out
mid-run.

## placement

An ordered fallback ladder of sandboxes: `{ ladder: Rung[] }` with 1 to 8
rungs, each `{ sandbox, model?, access?, preflight?, turnRetry? }` (`access`
is `{ profileRef?, profileRefs? }`). The spawn tries rung 1; when that rung
cannot place the box it moves to rung 2, and so on. Use it for "e2b first, then
a device, then local", or "this model on that box, a cheaper model elsewhere".
An axis a rung omits inherits the spawn's own top-level value (`model`,
`access`, `preflight`, `turnRetry`), so the ladder only states what differs.

`placement` replaces the top-level `sandbox`: passing both is refused with
`placement_invalid` (HTTP 400), as is an empty or malformed ladder, more than
8 rungs, or a rung whose `sandbox` carries `reuse` (a rung boots a fresh box).

A rung is skipped only when the box could not be placed, all before the agent
started: a failed preflight (`sandbox_preflight_failed`), a capacity or
overflow refusal from the provider (`sandbox_overflow_refused`, or the
provider's own typed `sandbox_*` code, kept as `errorClass`), an exhausted
egress pool (`sandbox_egress_pool_exhausted`), every egress address cooling
down for the model (`sandbox_egress_all_cooling`, nothing is booted), a provider that is not set up,
an offline device, or any other boot failure (`sandbox_boot_failed`,
`sandbox_proxy_failed`, `sandbox_workspace_setup_failed`,
`sandbox_app_serve_failed`). Any other failure (a bad `cwd`, an unknown
preflight probe, a policy refusal, a cancelled boot) would fail the same way on
every rung, so it ends the walk with its own code and the `attempts` so far.
Matching is on typed codes, never on provider message text.

Once a rung has started the agent the ladder is finished: a failure after that
point never moves the session to another rung. That is `turnRetry`'s job.

The descriptor records `placement: { rung, ladder, attempts }`: `rung` is the
0-based rung the session runs on, `ladder` the requested ladder (with inherited
axes filled in), and `attempts` one entry per rung tried: `{ rung, provider,
model?, outcome: "ok" | "failed", errorClass?, egressIp?, durationMs }`. A
spawn that skipped rungs also returns a warning naming them.

When every rung fails the spawn fails with `sandbox_placement_exhausted`
(HTTP 502); the message and `details.attempts` list every attempt in order.

`session_migrate` and a fresh-box `session_restart` re-place from rung 1 of
the recorded ladder (a migrate with an explicit `sandbox` leaves the ladder),
and carry `preflight` and `placement` onto the new session. A rung's `sandbox`,
`model`, `preflight` and `turnRetry` are replayed on both. A rung's `access` is
replayed by `session_migrate` only: a restart keeps the session's own
credentials rather than re-resolving them per rung. A restart whose ladder
stops on a non-placement failure reports `sandbox_box_start_failed` and names
the underlying code in the message.

## agent

The ONE agent reference for this spawn: an AIP-42 agent id, an explicit
`AGENT.md` path (a value containing `/` or `\`, or ending in `.md`), or a
role name (`executor`, `supervisor`, or a pack role from `role_list`). A path
becomes `agentPath`. A bare id is looked up in the spawn `cwd` first
(`<cwd>/.agents/<id>/AGENT.md`, then `<cwd>/.agentproto/agents/<id>/AGENT.md`)
and then in the daemon workspace catalog — the workspaces registered in
`workspaces.json`, active first, using the same two layouts — so a caller
whose `cwd` is an unrelated monorepo still finds a catalog agent. A valid
repo-local manifest wins over the catalog and over a role of the same name;
when a repo-local manifest cannot be loaded, a bare `agent` retries the next
catalog candidate and then falls back to a role of that name when one exists
(an explicit `agentId`/`agentPath` still fails loudly). `agentId`, `agentPath`
and `role` keep working as aliases; pass only one of `agent`, `agentId` or
`agentPath`. `role` is deprecated in favour of `agent` and will be removed in
`@agentproto/runtime` 6.0.0; a caller that passes it still gets the same
behaviour plus a deprecation warning.

## agentId

Alias of `agent`. AIP-42 agent by logical id. The daemon loads
`<cwd>/.agents/<agentId>/AGENT.md`, then
`<cwd>/.agentproto/agents/<agentId>/AGENT.md` when the first layout is absent,
and applies its prompt, persona, model, skills and tools as spawn DEFAULTS; a
field you pass on the call always wins. The by-id twin of `agentPath`; when
both are set, `agentPath` wins. This is the same field `POST /sessions/agent`
already takes. A manifest that cannot be found or read fails the spawn with
`agent_manifest_unresolved` / `agent_manifest_unreadable`.

## agentPath

Alias of `agent`. AIP-42 agent by explicit AGENT.md path, absolute or relative
to the resolved `cwd`. Same default-filling semantics as `agentId`, and it wins
when both are set. The session records the manifest identity in
`meta.agentManifestPath`, `meta.agentId` and `meta.agentRoleHash`.

## operator

AIP-46 operator binding. The session records which operator it works for:
`operator:<slug>`, `operator:<slug>@<owner>/<workspace>` or
`ws://operators/<slug>`. A bare slug is not a ref. The `ws://` form is stored
in its compact form `operator:<slug>` and never gains a workspace suffix.

It binds, it does not authorize: it grants no permission and does not choose
the node scope (that comes from the spawn's ground).

The daemon has no operator resolver, so "resolved at spawn" means the ref is
well formed; a malformed ref is refused with `operator_unresolvable` before
any session starts. Whether the operator exists is the check of the host that
composes the agent, made before it names the operator here.

Who may name one (rule 4): the host (no calling session) may name any
operator. A calling session may name only the operator of its OWN session;
any other ref is refused with `delegation_denied`. A nested spawn that names
no operator starts without one: the operator is never inherited from the
caller. A continuation (`session_restart`, `session_continue_fresh`) carries
the operator and its digest forward from the registry, never from the
request.

Naming is not proving. A launch is never refused for lacking the proof, but
the session row records `operatorProved: true` only when the call carried the
operator proof and no session called, or when the caller is a session the
daemon verified (a scope token or session credential, never an id the request
only declared) whose own operator is proved and is the operator named. Any
other launch starts all the same, records `operatorProved: false` and returns a
warning. For such a session the `allow` rules written for its own agent are
read as not written, and so are its `notify` rules unless they make the result
stricter (its `ask` and `deny` still apply, and the inherited rules
and defaults go on), it holds no delegation, and as a delegate it cannot
answer: the request stays open for the next responder. A row written before
the proof existed has no flag and counts as not proved. A restart, resume or
`session_continue_fresh` copies the flag from the row it replaces and never
creates it, even when the caller carries the operator proof: to prove an
operator, launch again with the proof. `session_list` shows `operatorProved`
and `permissions_explain` shows why an identity is not proved.

The same `delegation_denied` code also reports the AIP-46 agent gate: with
`defaults.spawn.delegationGate: "enforce"`, a child the caller's bound agent
does not declare in `delegatesTo` is refused with `details.gate: "agent"`,
`details.callerAgent`, `details.childAgent`, `details.delegatesTo` and
`details.legacyCode: "role_spawn_denied"`. `details.childAgent` is the child's
manifest id when one is bound (`agent`/`agentId`), else its resolved role name;
a caller must name the manifest id to declare such a child. An `allowed` child
skips only the open-mode level comparison — a parent with `spawnableRoles` or
`toolPolicy.delegation: "deny"` is still constrained. The default `observe`
mode refuses nothing and only counts the pair for `GET /permissions/grants`.

For a manifest-bound caller (`agent`/`agentId`/`agentPath`), the runtime
reads the manifest's `delegates_to` once at spawn, resolves each entry to an
agent identity (an agent id, an `@owner/` prefix ignored, or a role name),
and records the resolved list on the session as `meta.agentDelegatesTo`. The
gate compares the child's bound agent (its manifest id, or its role name)
against that frozen list and never re-reads the file. An absent or empty list
is `undeclared` (the schema defaults the field to `[]`, so "declares none"
cannot be told apart, and AIP-46's deny-by-default is not applied yet). An
entry given as a path, `file` or `inline` is not resolved yet: the spawn
carries a warning and the agent is `undeclared`. Edit the manifest and
respawn to apply a change; a restart carries the recorded list, and
`session_continue_fresh` carries the recorded list and the manifest id too (an
explicit `agent` or `role` in the continuation request wins instead and
nothing is carried).

## operatorDigest

The host's digest of the operator body it resolved when it composed this
session, recorded beside `operator`. Opaque to the daemon. Giving it without
an `operator` is refused with `operator_unresolvable`.

It lets a later read flag drift: pass the current digest to
`session_role_refresh` (`operatorDigest`) or a map of current digests to
`session_list` (`operatorDigests`, keyed by operator ref) and a session whose
recorded digest differs is reported with `operatorStale: true`. The daemon
never advances the recorded digest by itself.

## full

Response-shape switch, it changes NOTHING about the spawn, only about what
the answer carries.

By DEFAULT `agent_start` answers with the COMPACT projection: the session's
identity/routing fields (id, slug/name/label, status, cwd, adapter, model,
mode, posture, parent, depth, timestamps…) plus COUNTERS for the bulky
fields (`availableCommandsCount`, `availableModesCount`,
`configOptionsCount`, `mcpServerCount`, `skillsCount`) and a
`commandsRef` pointing at the `session_commands` tool that serves the
slash-command list page by page.

`full: true` restores the RAW descriptor, every field, byte for byte the
pre-projection answer, including the heavy ones (`availableCommands`,
`availableModes`, `configOptions`, the full `mcpServers` specs and
`appendSystemPrompt`, i.e. the AGENTS.md body). Use it when you really need
one of those fields; the answer is then as big as it always was (~29 KB on
a session with 60 commands and an AGENTS.md).

The same precedent as `session_list` / `adapter_list`: the list surfaces
are compact by default with a `full:true` escape hatch.

## fields

Response-shape switch, an explicit allowlist of the fields the answer
carries (`["id", "model", …]`). `id` is always kept, whatever the list says.
So are `deduped: true` and `dedupeSource` when the call reused an existing
session instead of spawning one; both are absent on a real spawn.

The named fields are served from the RAW descriptor, so asking for a heavy
field on purpose (`fields: ["availableCommands"]`) works; the compact
counters stay available too. Every other field is dropped from the answer.

Same convention as `?fields=` on the HTTP session routes
(`GET /sessions/:id`).

## labelAddressing

How other sessions may reach this one by name (`label:<x>`):

- `"tree"` (default, from `defaults.messaging.labelAddressing`) — a family name
  for the parent and siblings only, unique within the family.
- `"open"` — anyone may use it, with no uniqueness check.
- `"operator"` — only a label an operator stamped is usable.

The label itself is set with `label` (or `session_rename`); the address is
resolved by `message_send`, `agent_prompt` and friends.

## exclusiveLabel

Opt-in: refuse (error `label_in_use`, with the holder id) when another LIVE
session already carries `label` as its operatorLabel, unless `succeeds` names
that holder (a declared hand-over; the holder then gives up the label).

## daemonMount

Explicitly mount the daemon's own scoped `/mcp` gateway for this spawn. The
universal default already injects it for every on-host adapter; this flag is
mainly for a sandbox spawn or when the default was opted out of with
`mcpServers: []`. A sandbox spawn cannot reach the host loopback, so it is
skipped with a warning there.

## remoteParent

DAEMON-INTERNAL. When a session runs inside a sandbox box, its parent lives in
the HOST daemon's registry, not the box's. The host's spawn path sets this so
`message_parent` relays the report to the host's relay endpoint instead of a
local lookup. A session caller that supplies it is refused.

## credentialRelay

DAEMON-INTERNAL, exactly like `remoteParent`: where a box session's nested
spawns ask the HOST to resolve an auth profile the box does not hold. Set only
by the host daemon's spawn path when it boots a box.

## blindSecrets

DAEMON-INTERNAL, exactly like `credentialRelay`: the fake tokens, the host relay
as `HTTPS_PROXY` and the public CA PEM that the host forwards into a box's
`agent_start` when the spawn asked for `secrets` on a `sandbox`. Never a real
value. Set only by the host daemon's spawn path; refused from a session caller.

## hooks

Semantic hooks for this session (AIP-71, the AGENT level of the three-level
config: agent > workspace > daemon). `hooks.clerk` configures the AIP-68 clerk
pass that runs after a turn ends. Metadata only for harness hook callbacks.

## resumeFrom

Resume the work of a DEAD session without a fresh blank start: its last
checkpoint is restored onto this spawn's checkout
(`git restore --source=<ref>`) and its work branch is reused. `sessionId` names
the session explicitly; `label`/`taskId` correlate with the dead sessions
carrying that label. A live session is never resumed.

## secrets

Blind secrets for a LOCAL spawn: `{ mode: "blind", allow?: ["<secret name>", ...], spaces?: ["<project/env>", ...] | "default", allowHosts?: ["<host>", ...], envTemplate?: "<dotenv text>" }`
(at least one of `allow` / `spaces`).
The daemon asks the configured secrets broker for a session limited to the
`allow` names (and, on the agent lane, to the named vault spaces) and hands the agent only fake tokens (same shape as the real
key, useless elsewhere) in its environment, plus `HTTPS_PROXY`/`HTTP_PROXY`
and the CA bundle variables. The real value is substituted by the broker on
the wire, only toward the hosts and methods the secret's rule allows (reads by
default; a write waits for a human approval). The broker session is revoked
when the session exits, crashes or fails to start.

Refused with `secrets_not_enabled` when no broker is configured
(`AGENTPROTO_SECRETS_BROKER_DIR` names the broker's state directory), with
`secrets_unsupported_target` for `cloud` or device spawns (and for `sandbox`
unless the sandbox relay below is on), and with
`secrets_open_failed` when the broker rejects the session (unknown name, locked
vault, unreachable broker); the same field is accepted on `POST /sessions/agent`. An empty `allow` opens a session with no secrets. Without `allowHosts`
other hosts pass through untouched; with it the session is closed to every
other host (the harness's own API host must then be listed).

A `sandbox` spawn may use `secrets` only when the daemon runs the host relay:
`AGENTPROTO_SECRETS_SANDBOX_RELAY=1` together with `AGENTPROTO_SECRETS_AGENT_LANE=1`,
and `AGENTPROTO_SECRETS_SANDBOX_RELAY_URL` (the `https://` URL the box uses to
reach the relay; loopback `http://` for a same-machine box). The box gets fake
tokens, `HTTPS_PROXY` pointing at the relay and a per-session CA, never a real
value; the relay token and the broker session are revoked when the session ends.
Egress goes through the host (its IP, an extra hop) and only HTTPS is relayed.

`spaces` scopes the session to vault spaces (`project/env`, e.g. `acme/dev`,
or `legacy`; lowercase `[a-z0-9_-]`, 32 characters per segment) and needs the
broker's agent lane, which is off by default: set
`AGENTPROTO_SECRETS_AGENT_LANE=1` on the daemon (with
`AGENTPROTO_SECRETS_BROKER_DIR`, or `AGENTPROTO_SECRETS_AGENT_SOCK` for another
`agent.sock`, such as the public one of an isolated install). The agent lane
opens and revokes the session over `agent.sock` only (never the admin socket),
the session lifetime is the broker's own ceiling (`--agent-max-ttl`), and
`allowHosts` must be hosts the broker's operator pre-approved. Without the
flag the admin lane is unchanged and `spaces` is refused with
`secrets_spaces_unsupported`. On the agent lane the scope must name at least one
space or secret.

`envTemplate` is inline dotenv text (at most 256 KiB, 256 distinct references)
whose values may hold `$$SECRET[project/env/NAME]$$` or `$$SECRET[NAME.part]$$`
for one part of a composite secret, e.g.
`STRIPE_API_KEY=$$SECRET[acme/dev/api/STRIPE_KEY]$$`. The daemon resolves each
reference through the broker's agent lane, within the session's `spaces`/`allow`,
and sets the variables in the agent's environment: each reference becomes the
session's fake token, plain lines (`PORT=3000`) pass through, and nothing is
written to disk. Inline text rather than a path: the caller reads its own
versioned template, and the daemon opens no file for it. Comments, blank lines,
`export ` and single or double quotes are accepted; there is no escape for the
`$$SECRET[` marker. Refused at spawn, before any session starts: with
`secrets_env_template_unsupported` without the agent lane
(`AGENTPROTO_SECRETS_AGENT_LANE=1`) and for `sandbox`, `cloud` or device spawns;
with `secrets_env_template_invalid` for a malformed line or reference, a
duplicate key, a reserved key (`PATH`, `HOME`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`,
`PYTHONPATH`, `BASH_ENV`, `*_PROXY`, `SSL_*`, `GIT_*`, ...) or an oversized template;
and with `secrets_open_failed` when a reference is unknown or outside the
session's spaces (one neutral message), or when a template key is also declared
by a secret of the session with another token. Errors name a line and a
variable, never a reference, template text or token. The proxy and CA variables
always win over a template line.

`spaces: "default"` uses the workspace's entry in the daemon's local config
(machine-level, never in a repo): `"secrets": { "defaultSpaces": { "<workspace slug>": ["acme/dev"] } }`
in `config.json`. The workspace is `workspaceSlug`, or the one containing
`cwd`. No entry means `secrets_spaces_unresolved`. A session started without
`secrets` gets no proxy, no fake token and no broker session.

## deviceBridge

DAEMON-INTERNAL. Set by the controller's device-sandbox bridge when this spawn
crossed a device pairing. Do not set it from a tool call.

## resumeSessionId

DAEMON-INTERNAL. Reattach to a prior adapter conversation instead of starting
blank. Not for tool callers; the restart/resume paths set it.

The folder is chosen in this order: an explicit `cwd` (or one set by a session
preset), then the folder of the resumed session, then the usual fallback
(`workspaceSlug`, the parent's folder, the active workspace). When the resumed
session's folder is gone or cannot be read, the call fails with
`resume_cwd_missing`, naming the session and the folder: restore it, or pass
`cwd`.

The resumed session's folder is not used, and the usual fallback applies, when:

- the target is a `sandbox` (a `device:<fp>` included), or the resumed session ran
  in a sandbox;
- `cloud` is combined with `workspaceSlug`: the slug selects the remote to clone;
- the id matches no session on this daemon, or names a session of another adapter
  or one with no recorded conversation (nothing is resumed then).

A worktree is never cut from a folder the caller did not name: with `worktree`, or
under the `worktrees.isolation: "always"` policy, a root resume with neither `cwd`
nor `workspaceSlug` fails with `worktree_requires_explicit_repo`. Pass `cwd` to
choose the repo. With `workspaceSlug` alone, the worktree is cut from the resumed
session's folder.
