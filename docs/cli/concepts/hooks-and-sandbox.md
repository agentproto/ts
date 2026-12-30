# Hooks and sandbox: two enforcement planes, one honest coverage limit

Two separate mechanisms answer "can an agent's command be controlled?" —
they are easy to conflate, and conflating them is the single most dangerous
mistake a workspace can make with this surface. This doc names them, says
which one a given policy needs, and states plainly how much of the
cross-harness catalog each one actually reaches.

## The two planes

**Plane 1 — semantic gate + logging.** The ACP `session/request_permission`
seam: when an adapter is about to run a tool, it can ask the daemon whether
to proceed, carrying the tool name and its `rawInput` (command/args). The
daemon evaluates a rule table against that request and decides
`allow | hold | deny` (`packages/runtime/src/sessions/sessions.ts:2406-2442`, rules
from `.agentproto/hooks.json` via `decide()` —
`packages/runtime/src/hooks-config.ts`). This is **soft**: it only fires for
adapters that raise the request, and only when the adapter's posture
requires asking at all — an adapter running in a bypass/accept-edits
posture never raises it, so a "deny" rule is silently a no-op there. It is
also **ACP-only**: harnesses with no ACP permission surface never reach this
seam regardless of rule config.

**Plane 2 — OS-level sandbox (blast radius).** `@agentproto/command-sandbox`
wraps a spawned process's argv through macOS Seatbelt (`sandbox-exec`) or
Linux bubblewrap (`bwrap`), denying filesystem access outside the workspace
and (in `strict` mode) all network (`packages/command-sandbox/src/index.ts`).
This is **unbypassable by the confined process** — it doesn't matter whether
the process asks permission, runs in-process, or belongs to a harness with
no ACP surface at all; the OS itself is enforcing the boundary. It has two
independent axes today:

- **`command_execute` confinement** — wraps one MCP-proxied shell command.
  Shipped and validated; reads `.agentproto/command-sandbox.json`'s
  top-level `mode` (`packages/runtime/src/command-tools.ts:294-345`,
  `loadSandboxConfig` in `command-sandbox/src/index.ts`). Default `"off"`.
- **Adapter-spawn confinement** — wraps the adapter's own child process at
  spawn, so it also confines whatever the harness does in-process (Bash,
  file edits, anything that never touches an MCP tool). This is the
  keystone that makes Plane 2 harness-agnostic: it binds the process
  boundary an in-process tool runs inside, which Plane 1 can never see.
  Shipped as of `@agentproto/harness`; controlled by the
  `adapterSpawn` key in `.agentproto/command-sandbox.json` and the
  `agent_start.commandSandbox` MCP field (`"off" | "workspace" | "strict"`).
  See "Config surfaces" below.

**Which plane a policy needs:**

| Policy | Plane | Why |
|---|---|---|
| "log every command / tool call" | 1 | observability, not enforcement |
| "gate `git push` on a review" | 1 | workflow decision; needs the command string + a soft hold |
| "escalate migrations to a human" | 1 | intent-level, rule-matched |
| "block `rm -rf ~`; no network; writes only in cwd" | **2** | must be **unbypassable** — a soft Plane-1 hold is defeated by bypass posture or any in-process tool |

**Hard security must live in Plane 2. Never sell a Plane-1 hold as a
security boundary.** `hooks-config.ts` enforces this at config-load time: a
rule that declares `intent:"security"` cannot compile to `plane:"semantic"`
with action `"hold"` or `"deny"` — that combination throws a
`HooksConfigError` rather than silently under-enforcing (the "RISK-0 GUARD",
`packages/runtime/src/hooks-config.ts:127-135`). Security intent must be
expressed as `plane:"blast-radius"` instead, which today means engaging the
`command-sandbox.json` axes above — a `"blast-radius"` rule in `hooks.json`
is recorded for the record but has no enforcement effect at the Plane-1 seam
(`decide()` only ever consults `plane:"semantic"` rules,
`hooks-config.ts:279-285`).

## Cross-harness coverage — the three tiers

The catalog has 14 agent adapters
(`packages/cli/src/registry/catalog.ts`) — 12 wrapping third-party
agent CLIs plus 2 first-party runtimes (claude-sdk, mastra-agent).
`protocol:"acp"` is not, by
itself, a reliable signal for Plane-1 reach: two adapters declare it but run
tools in-process behind a local ACP host and never raise
`request_permission`. Ranked by what Plane 1 can actually do with each:

| Tier | Adapters | Raises `request_permission`? | Plane 1 reach | Plane 2 reach |
|---|---|---|---|---|
| **1 — Blockable** | antigravity, claude-code, codex, copilot-cli, grok-cli, hermes, opencode, openclaw | Yes, client-mediated | Log **and** gate/deny | Confined (both axes) |
| **2 — Observable only** | claude-sdk, mastra-agent | No — in-process, `bypassPermissions`; ACP is transport only | Log only (after the fact) | Confined (both axes) |
| **3 — Opaque** | jcode, pi, mastracode, mastracode-inprocess | No ACP surface at all | Neither, without a bespoke per-harness shim | Confined (both axes) |

**~8/14 harnesses are semantically gateable (tier 1). ~10/14 are loggable
(tiers 1+2). ~4/14 are opaque to Plane 1 entirely (tier 3).** State this
loudly on every surface that talks about "a cross-harness hook engine" — a
silent ~50% cliff reads as 100% coverage, and that's the exact failure mode
this doc exists to prevent.

**Plane 2 confines all three tiers uniformly, once the adapter-spawn axis is
engaged for a workspace.** Because it binds the OS process boundary rather
than an ACP-reported event, it doesn't care which tier an adapter is in —
tier-3 pi/mastracode get the identical filesystem/network confinement tier-1
claude-code gets. This is why blast-radius policies belong in Plane 2: it's
the only layer with no coverage cliff.

## Config surfaces

**`.agentproto/hooks.json`** — Plane 1's rule table
(`packages/runtime/src/hooks-config.ts`). Each rule declares which plane it
needs and matches on tool name, a command regex, positional argv regexes, or
a path glob:

```json
{
  "version": 1,
  "rules": [
    { "id": "log-all-bash", "plane": "semantic", "match": { "tool": "Bash" }, "action": "log" }
  ]
}
```

`match.tool` is compared with the tool's own name (`Write`, `Bash`, `mcp__<server>__<tool>`), the one the harness announces for the call, not with the
title a permission prompt displays (`Write new.txt`, the command itself, `srv: ok`). A rule written for a displayed title no longer matches; write it for
the tool name. When a harness gives no tool name for a prompt, the displayed title is what is compared.

Shipped actions: `log | allow | hold | deny | gate | approve` (`"log"` never
changes the decision — it only tags a match for `tool_calls_list`). `"gate"`
runs a shell command at the seam, with `git push` as the canonical first rule.
A command that fails denies the held permission. A command that passes leaves
it held for an answer: `hooks.json` can only harden. To approve without an
answer, write an `allow` in `approvals.rules`, limited to the same command (on
the whole tool it would approve its other calls too); the gate's command then
still has to pass.

#### A pinned, single-use approval for an imported tool

`action:"approve"` is the historical shape of the seam, but today every
non-allow rule on an imported-MCP tool (`hold`, `deny`, `gate` and `approve`)
opens the same approval behind the daemon's approvals engine instead of the
plain Allow/Reject prompt. A `deny` rule at this seam is a human decision,
not a silent refusal: only the deny grants and the action gate's `deny`
verdict refuse hard. The rules also stay beneath a `tools.modes` line on the
imported target `<alias>/<tool>`: `auto` runs with nothing opened, `approve`
asks through the engine with the line's `approver`, `bypass` runs without a
prompt (owner only, journalled).

```json
{
  "id": "approve-transfer",
  "plane": "semantic",
  "match": { "tool": "imported:payments/create_transfer" },
  "action": "approve",
  "approve": { "expiresInMs": 300000 }
}
```

- The guard opens an approval of kind `imported-tool:<alias>/<tool>` whose
  payload is `{alias, toolName, args}` (pinned by its sha256), with a readable
  preview (values under keys such as `token`, `secret`, `password`, `api_key`
  are masked, long strings are cut). `approve.expiresInMs` sets how long it can
  be decided (default 10 minutes). The request is bound to the calling session,
  or to the operator for a host call, and uses the engine's default channels.
- The guard never decides: it waits for a human channel. On approval it
  consumes the approval against the payload recomputed from the arguments about
  to be sent, then forwards the call. A refusal, an expiry, a timeout, an
  engine error, or a consume that fails (already used, different arguments,
  other requester) refuses the call and nothing is sent. An approval cannot be
  reused for a second call.
- The pinned payload is stored with the approval record, so it holds the real
  arguments; only the preview is masked.
- Without an approvals engine, a matching non-allow rule refuses the call.
- Like the other non-allow actions, `approve` with `intent:"security"` on the
  semantic plane is refused at load.

A `hold` (or `deny`/`gate`/`approve`) rule also applies to imported-MCP tool calls
through the per-call guard, as the same engine approval: it appears in
`GET /approvals` and is delivered through `approvals.routing`/REACH like any
other engine approval. Every path that reaches an imported tool now
carries the calling session (`/mcp/imported/<id>`, `POST /mcps/proxy/call`,
`transmit_message`, plus the existing `mcp_imported_call` and the `/mcp`
`app_tool_call`), so the request is bound to that session, the rule is read from
that session's own `.agentproto/hooks.json`, and a session the daemon does
not know is refused. A call with no caller stays a host call: the rule comes
from the daemon's workspace and the approval is attributed to `"daemon"`.
A bundle's imported mounts already named the session in their URL; they now
also carry the identity header, and an imported mount a caller supplies itself
is stamped with the session id at spawn the same way the daemon self-mount is
(never with the session token: the passthrough does not evaluate proof).

**`.agentproto/command-sandbox.json`** — Plane 2's config, covering the two
axes above with deliberately separate keys (a misconfigured
`command_execute` jail breaks one shell command; a misconfigured
adapter-spawn jail breaks the whole session — a strictly bigger blast
radius that warrants its own explicit opt-in rather than inheriting the
other axis's setting):

```json
{
  "mode": "workspace",
  "adapterSpawn": { "mode": "workspace" }
}
```

`mode` (top-level) governs `command_execute`; `adapterSpawn.mode` governs
the adapter-spawn axis. Both accept `"off" | "workspace" | "strict"`; both
fail the confined operation outright if no backend is installed for the
platform rather than silently running unconfined. `AGENTPROTO_ADAPTER_COMMAND_SANDBOX_MODE`
is the env-var escape hatch for the adapter-spawn axis (mirroring
`AGENTPROTO_COMMAND_SANDBOX_MODE` for `command_execute`).

**`SandboxZones` and `localPorts`.** A programmatic `SandboxPolicy` with `zones`
closes every write outside its `writable` paths and can also set `localPorts`:
this machine's own addresses are then closed to the confined program and the
commands it runs, except those TCP ports and Unix sockets under the writable
zones and `extraWritePaths`. The internet stays open, and a server the program
starts itself is closed to it too. `localPorts` is macOS Seatbelt only; a
backend without `closesThisMachine` (bubblewrap) refuses the policy. On macOS,
any zoned policy also denies `lsopen` and `appleevent-send`, so the confined
session cannot ask the system to open a file, page or application or send
AppleScript messages to another application.

The file is write-protected from inside any confinement (`workspace` or
`strict`, both axes), with no option to turn that off: a confined process
cannot modify, create, delete, rename, chmod or hard-link
`<workspace>/.agentproto/command-sandbox.json`, nor rename or replace
`.agentproto` or the workspace directory and its parents. The rule is the last
one in the profile, so no `extraWritePaths` grant re-opens it; the rest of the
workspace, including other files in `.agentproto`, stays writable. On Linux
(bubblewrap) the config directory is a mount point and the file is bound
read-only. When `.agentproto` does not exist yet, the launch creates the empty
directory and binds it read-only (bwrap would create the mount point on the host
anyway), so the config file cannot be created there; the difference is that such
a session cannot write other files in that `.agentproto` either, and a
`.agentproto` without the config file is bound read-only whole. A workspace whose `.agentproto` (or `command-sandbox.json`) is a symbolic link that does not lead to an existing directory (file) is refused at launch with a clear error, since the config it stands for cannot be protected: fix or remove the link. On macOS a link chain that ends on an existing directory is fine; with bubblewrap any link there is refused, because a mount cannot protect the link itself (the session could replace it). Change the file from outside the confinement.

## Open decision: promoting tier-2 to tier-1

`claude-sdk` and `mastra-agent` both run behind a local ACP host
(`adapters/claude-sdk/src/options.ts`, `adapters/mastra-agent/src/acp-host.ts`)
but currently configure it with `bypassPermissions`, so they
never raise `request_permission` and land in tier 2 (observable, not
gateable). Both **could**, in principle, bridge their SDK-level
`canUseTool` callback into a real `request_permission` call instead of
bypassing — which would move them from tier 2 to tier 1 for *semantic*
gating. Plane 2 already covers their blast radius either way (they're
confined identically to every other tier once adapter-spawn confinement is
engaged), so this is purely a Plane-1 gating-reach question.

This is **a decision for maintainers to make, not a task queued here** — it
trades a change in these two adapters' default posture (with whatever
latency/UX cost a real permission round-trip adds to a first-party,
in-process harness) against closing 2/3 of the tier-2 gap. Raised for
discussion, not scheduled.
