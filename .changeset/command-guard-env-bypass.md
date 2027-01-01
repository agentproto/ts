---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Harden the command guard against session-supplied environment overrides.

Security: the command guard shim no longer reads its settings from the command's environment. A session or child process could previously set `AGENTPROTO_COMMAND_GUARD=off` (or redirect `AGENTPROTO_COMMAND_GUARD_HOME` to a forged config) to disable the guard, or export `SLOTS`, `BROAD`, `HEAVY_PACKAGES`, `LOAD`/`MEMORY` to defeat saturation refusal, slot limits, broad-command refusal and package classification. Mode, home, slots, broad policy, heavy packages and the load/memory facts now come from the daemon's host-owned config files only, so nothing a command can set changes a decision.

The three wait settings are the exception, and only in one direction: `AGENTPROTO_COMMAND_GUARD_TOP_WAIT`, `_MAX_WAIT` and `_HOST_WAIT` are read as CEILINGS. A caller may ask for a shorter wait than the host allows — a session's own command has to end before its harness's tool timeout, an app UI build before its own timeout — and the shim keeps the smaller value. Asking for a longer one has no effect, so a session cannot use those variables to keep its command waiting past what the host permits.

The `AGENTPROTO_COMMAND_GUARD_ALLOW` environment variable was already ignored by the shim. Operator unblocking continues to work through `agentproto host guard-exception`, which writes a host-owned, pid-bound exception file in the daemon home.

Nested-command admission is proven from host-side state (a live slot/overflow holder, or a shim-written admission record under the baked home) instead of trusting the `AGENTPROTO_COMMAND_GUARD_ADMITTED` environment marker. An admission record now carries the process start time of the command it describes and is only accepted while that pid still has it, so a recycled pid cannot inherit an admission inside the record's 24-hour window; stale write temporaries are swept. Ancestry and slot reclamation come from an absolute `ps` (or, on hosts without one, from `/proc`),
never from a `ps` found on `PATH`: a forged one could report a live holder's process group as
empty, get its slot reclaimed by the next command, and let one heavy command too many run.

Terminals now follow the host `mode` file like any other guarded session (session env can no longer
pin them to observe). `agentproto hook command-guard` no longer writes the ignored
`AGENTPROTO_COMMAND_GUARD=observe` line and removes it from a block written by an older version:
the shim takes its mode from the host config file, so the variable was a knob in appearance only.
Both `--mode` values are still accepted, for hooks already installed.

Behaviour change: broad policy is a host-level decision now. A command that spans the workspace — an app UI build, a worktree `pnpm build` bootstrap — is queued when the host `broad` file says `queue` and refused when it says `deny` (the default). The per-command `BROAD` override the daemon used to pass in the environment is gone, because a command that could ask for `queue` would lift the refusal for itself.
