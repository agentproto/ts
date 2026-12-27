# `agentproto doctor`

```text
agentproto doctor [--json] [--fix] [--only <step>...] [--skip <step>...]
```

Read-only health check of an agentproto install. Walks the onboarding
checklist and prints one line per check with the exact command that fixes it.
It writes nothing, starts no process and asks no prompt unless `--fix` is
passed.

| Step | Required | Checks |
|------|----------|--------|
| `preflight` | yes | Node.js ≥ 22.19.0 · OS (darwin/linux) · CLI version vs npm latest · `~/.agentproto` writable |
| `workspace` | yes | At least one registered workspace · cwd inside one |
| `daemon` | yes | `/health` on the configured port (version + uptime, vs this CLI) · macOS: launchd plist installed + loaded, plist PATH fresh vs your login shell · Node/adapter mismatch: when the daemon's Node binary (from `/health` `info.node`) differs from this CLI's Node, checks which catalog adapters resolve under the CLI's Node but not the daemon's — warns with the exact `npm i -g @agentproto/adapter-<slug> …` reinstall command |
| `agents` | yes | Each catalog adapter: package resolvable + its `version_check` presence probe passes. With none installed: warns with `agentproto install opencode` (a next step, not a failure) |
| `connect-machines` | no | Paired device count (`~/.agentproto/pairings.json`). Warns if no devices are paired and prints the exact pairing commands for the chosen direction (pilot vs be piloted) |
| `auth` | no | Auth profiles (count, enabled) · credentials `auth discover` finds that aren't imported yet |
| `clients` | no | Each detected coding client: agentproto MCP server still present in its config, pinned URL matches the daemon port |
| `devices` | no | Paired device count (`~/.agentproto/pairings.json`) · any device never seen, or not seen in 30+ days · any registered host whose dial/handshake has been failing recently (prints the re-pair remediation hint) |
| `rendezvous` | no | Whether the configured (or hosted-default) rendezvous broker is reachable, direct or through an `HTTPS_PROXY` — surfaces proxy-related dial failures that would otherwise only appear deep inside `pair accept`/`devices add` |
| `skills` | no | Each skill-capable adapter: agentproto skill pack installed and current |
| `apps` | no | Public app catalog: available and installed versions, update availability, and whether an installed app under a replaced id has a successor entry; skipped when the catalog is unavailable |
| `local-models` ("Inference endpoints") | no | Each named LLM-gateway endpoint (`~/.agentproto/llm-endpoints.json`, plus `forge` if `FORGE_BASE_URL` is set) answers `GET <baseUrl>/models`; for a reachable one, its connector's own model listing (load state, context size) |
| `hooks` | no | Claude Code hook configuration (pre-compact checkpoint, command guard) and whether the hook commands resolve in the login-shell PATH |

Secrets are never read into the report — `auth` lists only origin, endpoint
and method.

## Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--fix` | `false` | Set `"crossSessionInbound": "accept"` in `~/.claude/settings.json` so a Claude Code `bypassPermissions` session accepts messages from other sessions (backs the file up first, keeps every other key, prints the diff); also prints, without writing it, the hook-PATH diff when the `agentproto hook` commands do not resolve in the login-shell PATH. |
| `--json` | `false` | Print `{ version, platform, steps, summary }` instead of the human report. Attach it to bug reports. |
| `--only <step>` | *(all)* | Run only this step; repeatable. |
| `--skip <step>` | *(none)* | Skip this step; repeatable. |
| `-h`, `--help` | | Usage. |

An unknown step id exits `2`.

## Output

```text
agentproto doctor — v0.21.5 · darwin/arm64

Daemon
  ✓ Daemon /health  v0.21.5, up 11m18s at http://127.0.0.1:18790
  ! launchd service  not installed (a foreground `agentproto serve` also works)
      → fix: agentproto daemon install

Skills (optional)
  ! claude-code  plugin v0.5.0 is older than the pack v0.8.3
      → fix: agentproto install skill/agentproto-pack --force

25 ok · 9 warn · 0 missing · 0 broken
Run `agentproto doctor --json` and attach it to bug reports.
```

Glyphs: `✓` ok · `!` warn · `✗` missing/broken · `-` skipped. Colour only
when stdout is a TTY and `NO_COLOR` is unset.

A check that couldn't run (offline npm, a failed login-shell probe, a step
over its time budget) reports `warn` with `not checked: <reason>` — never
`broken`. A step that throws becomes a single `broken` check and the rest
still run.

## Exit code

`1` when a required step (`preflight`, `workspace`, `daemon`, `agents`) has a
`missing` or `broken` check, `0` otherwise. `warn` never fails.

## Examples

```bash
# The whole checklist
agentproto doctor

# Just the daemon, as JSON
agentproto doctor --only daemon --json

# Skip the slower adapter probes
agentproto doctor --skip agents
```

## See also

- [`onboard.md`](./onboard.md) — wire MCP + skills in one pass
- [`daemon.md`](./daemon.md) — the `daemon` step's fixes
- [`install-mcp.md`](./install-mcp.md) — the `clients` step's fixes
- [`auth.md`](./auth.md) — `auth discover` / `auth profile import`
- [`llm.md`](./llm.md) — the `local-models` step's endpoints, managed directly
