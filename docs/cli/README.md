# `agentproto` CLI

The `agentproto` binary is the reference host for AgentProto agent-CLI
adapters. It installs adapter packages (`claude-code`, `claude-sdk`,
`hermes`, `opencode`, `jcode`, `codex`, `mastra-agent`, `openclaw`, `antigravity`, `grok-cli`, `copilot-cli`, …), runs them locally
for a single turn or a long-lived session, exposes them as a daemon over
an outbound WebSocket tunnel, and orchestrates multi-agent swarms
through the runtime kernel.

This tree is **tool docs** — what the binary does, what flags it takes,
what files it touches. For the protocol it implements, see the AIPs
at <https://agentproto.sh/docs>.

> **Status:** 2.x. See
> [`../../VERSIONING.md`](../../VERSIONING.md) for what may change between
> minor releases.

## Three ways in

Pick whichever matches what you're trying to do:

- **Run a Claude Code (or other) session locally** —
  [`getting-started.md`](./getting-started.md) walks through `install`
  + `run` for a single turn. For a persistent session attached to your
  terminal, see [`verbs/sessions.md`](./verbs/sessions.md).
- **Share your machine with a hosted agent** (a self-hosted
  gateway, …) — see [`verbs/auth.md`](./verbs/auth.md) for the device
  flow, then [`verbs/serve.md`](./verbs/serve.md) for the daemon with
  `--connect`.
- **Orchestrate a multi-agent swarm** —
  [`concepts/swarms.md`](./concepts/swarms.md) introduces the model,
  [`verbs/run-swarm.md`](./verbs/run-swarm.md) covers the verb.

## Reference

### Verbs

- [`agentproto agent`](./verbs/agent.md) — create/list AIP-42 agent manifests under `.agents/<id>/AGENT.md`
- [`agentproto app`](./verbs/app.md) — package, unpack, or serve an agentproto app bundle (.agentapp)
- [`agentproto access`](./verbs/access.md) — the persons of this host, their identities and what is bound to them (operator, at the machine)
- [`agentproto acp`](./verbs/acp.md) — manage generic ACP agents (zero-code ACP CLIs)
- [`agentproto adapters`](./verbs/adapters.md) — manage runtime adapters (swarm-kernel substrates/dispatchers/executors)
- [`agentproto auth`](./verbs/auth.md) — credentials: provider API keys, auth profiles, host login (RFC 8628 device flow)
- [`agentproto brain`](./verbs/brain.md) — fuzzy (BM25) search over a workspace's ingested session transcripts
- [`agentproto browser`](./verbs/browser.md) — manage browser service sessions (Camofox, Bureau, Chromium)
- [`agentproto call`](./verbs/call.md): call a daemon tool by its MCP name, with options derived from its input schema (REST twin: `POST /tools/<name>`)
- [`agentproto chat` / `chat-tui`](./verbs/chat.md) — interactive REPL on a daemon agent session
- [`agentproto config`](./verbs/config.md) — read/write `~/.agentproto/config.json`
- [`agentproto conversation`](./verbs/conversation.md) — locate the native transcript behind a session, or the session behind a native transcript
- [`agentproto cron`](./verbs/cron.md) — durable cron jobs on the daemon (command, fresh agent, or re-prompt a live session)
- [`agentproto daemon`](./verbs/daemon.md) — install/start/restart/stop the background service
- [`agentproto devices`](./verbs/devices.md) — list/rename/revoke devices known to this daemon
- [`agentproto doctor`](./verbs/doctor.md) — read-only health check of the whole install (`--json` for bug reports)
- [`agentproto harness`](./verbs/harness.md) — freshness + safe upgrades of the agent CLI each adapter spawns (`outdated` / `check` / `upgrade`, with rollback)
- [`agentproto github`](./verbs/github.md) — manage GitHub App installation profiles and their keychain-stored private keys
- [`agentproto host`](./verbs/host.md) — `load`: why is this machine slow; `health`: OK/WARN/CRIT verdict on whether it can take more agents
- [`agentproto install`](./verbs/install.md) — install an adapter or a runtime profile
- [`agentproto install-mcp`](./verbs/install-mcp.md) — register the daemon's MCP server with installed coding CLIs
- [`agentproto jury`](./verbs/jury.md) — run, inspect, and cancel multi-agent juries (blind scores, reveal, bounded debate)
- [`agentproto mcp-bridge`](./verbs/mcp-bridge.md) — stdio MCP proxy to the daemon `/mcp` endpoint
- [`agentproto mcp-app`](./verbs/mcp-app.md) — stdio MCP server scoped to one installed app's tools
- [`agentproto mcp`](./verbs/mcp.md) — imported-MCP maintenance: OAuth login for remote MCPs, move secrets to the keychain, mount imports natively per adapter
- [`agentproto models`](./verbs/models.md) — list runnable models per adapter with provider-key status
- [`agentproto onboard`](./verbs/onboard.md) — alias of the `setup` wizard
- [`agentproto operator-credential`](./verbs/operator-credential.md) — the secret file this machine uses to show its daemon that a call is the operator's own (`status`, `rotate`)
- [`agentproto pack`](./verbs/pack.md) — generate a versioned skill pack from a manifest
- [`agentproto pair`](./verbs/pair.md) — end-to-end pairing with a daemon over an untrusted rendezvous
- [`agentproto permissions`](./verbs/permissions.md) — held tool-permission requests: list, approve/deny, answer harness questions, or auto-resolve with `watch` rules
- [`agentproto policy`](./verbs/policy.md) — CLI surface for the daemon's completion-policy engine (shell/judge gates, commit + human-ack)
- [`agentproto review`](./verbs/review.md) — run, verify and scaffold REVIEW.md reviews (pre-push hook + GitHub Actions shim)
- [`agentproto provider-preset`](./verbs/presets.md) — list provider gateway definitions + key-env status
- [`agentproto preset`](./verbs/preset.md) — manage saved user spawn configurations
- [`agentproto quota`](./verbs/quota.md) — live provider quota for a named auth profile (AIP-67)
- [`agentproto accounts`](./verbs/accounts.md) — account slots (`slot:claude-primary`): list slots and account health, swap a primary/secondary pair, prefer within a multi-account slot, move alive sessions
- [`agentproto remote`](./verbs/remote.md) — publish this gateway (or another local port) to the internet via Cloudflare, bearer-gated
- [`agentproto rendezvous`](./verbs/rendezvous.md) — self-host the untrusted pairing broker
- [`agentproto run`](./verbs/run.md) — one-shot adapter turn
- [`agentproto run-swarm`](./verbs/run-swarm.md) — kernel-routed multi-agent loop
- [`agentproto sandbox`](./verbs/sandbox.md) — attach to an already-existing sandbox (Box/e2b) without tearing it down
- [`agentproto sentinel`](./verbs/sentinel.md) — watch a GitHub PR/subject, deliver matching events back into a session's inbox
- [`agentproto serve`](./verbs/serve.md) — daemon mode (local-only or tunnelled)
- [`agentproto sessions`](./verbs/sessions.md) — browse/start/attach/stop daemon sessions
- [`agentproto setup`](./verbs/setup.md) — onboarding wizard (no slug), or re-run an adapter's post-install pipeline (`setup <slug>`)
- [`agentproto task`](./verbs/task.md) — create/list/claim/update tasks on the daemon's Task ledger
- [`agentproto tools`](./verbs/tools.md): list the daemon tools this caller may call (REST twin: `GET /tools`)
- [`agentproto tunnel`](./verbs/tunnel.md) — manage public Cloudflare/Ngrok tunnels
- [`agentproto usage`](./verbs/usage.md) — local-derived, provider-agnostic spend estimate over a rolling window
- [`agentproto voice`](./verbs/voice.md) — owner-side voice provider setup (credentials, status, preferences)
- [`agentproto workflow`](./verbs/workflow.md) — start, inspect, and cancel background workflow runs on the daemon
- [`agentproto workspace`](./verbs/workspace.md) — register local workspaces; `check` verifies an AIP-34 workspace/v2 tree
- [`agentproto worktree`](./verbs/worktree.md) — git worktree lifecycle (provision under `worktrees.root`, status-aware `ls`, guarded/salvage removal, `gc`)
- [`agentproto branch`](./verbs/branch.md) — branch gc: classify local/remote/orphan refs as reclaim/review/hold, reversible apply, review queue, operator approve/restore
- [`agentproto maintain`](./verbs/maintain.md) — plan/review (and optionally apply) branch + worktree + sandbox checkpoint gc for a repo, via the built-in `repo-maintenance` app's workflow
- [`agentproto steward`](./verbs/steward.md) — judge idle agent sessions, then close or flag them with a recorded outcome, via the built-in `session-steward` app's workflow (dry run by default)

### Concepts

- [Harnesses](./concepts/harnesses.md) — the agent CLI a session runs, and the `harness`/`adapter` deprecation
- [Plugins](./concepts/plugins.md) — extending the swarm kernel
- [Roles](./concepts/roles.md) — spawn-time delegation gate, the privilege lattice, and role packs
- [Runtime profiles](./concepts/runtime-profiles.md) — `runtime-profile/<name>` scaffolding
- [Swarms](./concepts/swarms.md) — manifest + kernel cycle model
- [Credentials](./concepts/credentials.md) — how host tokens are stored
- [Device fleet](./concepts/device-fleet.md) — driving a fleet of paired hosts from one controller: the three capabilities, bring-up, addressing, and the F1–F12 failure taxonomy
- [Hooks and sandbox](./concepts/hooks-and-sandbox.md) — the two enforcement planes (ACP semantic gate vs. OS sandbox), the 3-tier cross-harness coverage matrix, and config surfaces (`.agentproto/hooks.json`, `.agentproto/command-sandbox.json`)
- [Session transcripts](./concepts/session-transcripts.md) — structured per-session capture, event kinds, native vs daemon export

### Guides

- [Use agentproto as an MCP server inside coding CLIs](./guides/mcp-in-coding-cli.md) — register the daemon in Claude Code, Codex, and Hermes
- [Agent tools inside your app's agent](./guides/app-agent-tools.md) — the daemon MCP tools an app's spawned agents get, and how AGENT.md shapes the spawn
- [Create an agentproto app](./guides/create-agentproto-app.md) — scaffold, build, and serve an app bundle end to end
- [Build your own agent app](./guides/build-your-own-agent-app.md) — concepts, authoring, UI, data, lifecycle, testing, and packaging, end to end
- [Sandboxes and rendezvous: boot-and-drive vs. attach](./guides/sandbox-rendezvous.md) — connection models, keeping a box reachable, and the cost tradeoffs
- [Hand off from Claude Code to Codex](./guides/handoff.md) — checkpoint a session and continue its work on another harness, with `--dry-run`
- [Harness upgrades](./guides/harness-upgrades.md) — keep the agent CLIs adapters spawn current: `harness outdated|check|upgrade`, the pinned-npx rule, range guard, rollback, and a weekly report cron
- [Find out why your daemon looks big](./guides/daemon-memory.md): read the `[heap]` floor, `GET /debug/heap`, heap snapshots, and the boot-resume levers on live session count

### File reference

- [`~/.agentproto/config.json` schema](./reference/config-schema.md)
- [`~/.agentproto/credentials.json` format](./reference/credentials-format.md)

## Install

```bash
npm i -g @agentproto/cli
agentproto --version
agentproto --version --check-updates   # also compare against the published version on npm
```

`--check-updates` makes one npm registry call and prints an update hint only
when a newer version is published; it prints nothing extra when already
current or offline. `--version` alone stays instant and offline — safe in
scripts and CI.

Node ≥ 22.19.0. Optional `node-pty` for terminal sessions —
`npm i -g node-pty` if you want `agentproto sessions terminal` and
PTY-backed agent attach.
