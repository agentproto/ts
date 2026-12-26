# `agentproto install`

```text
agentproto install <adapter-slug>             [--force] [--dry-run] [--skip-setup]
                                              [--allow-unverified]
agentproto install runtime-profile/<name>     [--force] [--dry-run] [--skip-setup]
                                              [--cwd <dir>] [--package <pkg>]
agentproto install skill/<slug>               [--pack <path|name>] [--target ...]
                                              [--force] [--dry-run] [--list]
                                              [--status]
                                              [--out <dir>]
```

Three argument shapes routed through the same verb:

- `<adapter-slug>` — install an agent CLI adapter (e.g. `claude-code`).
- `runtime-profile/<name>` — install a runtime profile (file
  scaffolding for a swarm setup).
- `skill/<slug>` — install AIP-3 skills from a skill pack into target
  agents. Without `--target`, the verb fans out to every installed
  adapter that declares a `metadata.skills` block.

All three are idempotent and re-runnable; `--force` re-runs even when
already-installed checks pass.

`agentproto install claude-code` installs the Claude Code CLI when `claude`
is missing. `agentproto install opencode` installs the OpenCode CLI version
pinned by its adapter. `agentproto install codex` installs the Codex CLI when
`codex` is missing. After installing a harness with a known login command, the
CLI offers sign-in when run interactively and prints the command for signing in
later.

## Adapter install

```bash
agentproto install claude-code
agentproto install hermes
agentproto install opencode --force          # reinstall ignoring version_check
agentproto install antigravity --dry-run     # print would-be steps
agentproto install goose --skip-setup        # install binary, skip post-install pipeline
```

Resolution: `<slug>` → `@agentproto/harness-<slug>` (the canonical AIP-70
spelling) first, falling back to `@agentproto/adapter-<slug>` from npm;
when both exist for one slug, `harness-` wins. If the
package isn't importable, the CLI bootstraps it by running
`npm i -g @agentproto/adapter-<slug>` first, then re-resolves. The CLI
reads the adapter's `AgentCliHandle` and walks its `install[]` block.

### Install methods supported

| Method | Status | Notes |
|--------|:--:|-------|
| `npm` | ✓ | `npm install [-g] <package>` |
| `uv` | ✓ | `uv tool install <package>` (Python-based agents) |
| `pip` | ✓ | `pip install [--user] <package>` |
| `pip3` | ✓ | `pip3 install [--user] <package>` |
| `pipx` | ✓ | `pipx install <package>` (isolated Python tools) |
| `brew` | ✓ | `brew install <package>` (supports `tap/repo/pkg` form) |
| `curl` | ✓ | Downloads `<url>`, optionally verifies `verify_sha256`, then `bash <script>`. Warns when no SHA is declared. |
| `download` | ✓ | Fetches archive (`.tar`/`.tar.gz`/`.tgz`/`.zip`), optionally verifies `verify_sha256`, extracts, copies `extract_bin` into `~/.local/bin` (or `$AGENTPROTO_BIN_DIR`), `chmod +x`. |
| `cargo` | ✓ | `cargo install <package>` |
| `go` | ✓ | `go install <package>` |
| `apt` / `dnf` / `pacman` | ✗ | Privilege-escalation policy isn't defined yet. |
| `choco` / `scoop` | ✗ | Windows-only; not yet platform-detected. |
| `vendored` | ✓ | Generic ACP agents: run the agent's `install_hint` through a recognized package manager (`npm`, `uv`, `pip`/`pip3`, `pipx`, `brew`, `cargo`, `go`). Fails loud with an actionable message if the hint is unsupported or the package manager is missing. |

Methods are tried **in order until one succeeds**. So adapters can
ship an `npm` step followed by a `curl`/`download` fallback, and the
fallback fires automatically when npm isn't viable.

`experimental: true` steps are skipped by default — they're listed in
the output for visibility but not run.

### `--allow-unverified`

```bash
agentproto install claude-code --allow-unverified
```

Opt-in to running `curl | bash` or `download` installers that declare no
`verify_sha256`. In an interactive terminal the CLI warns and proceeds; in a
non-interactive context (agent, daemon, CI) an unverified installer is
refused by default as a supply-chain mitigation. Pass `--allow-unverified`
to override the refusal.

### Idempotency

On macOS and Linux, "already installed" means what an app's session looks for:
the exact npm package the adapter runs must be in an npm directory on PATH, and
its program must start (`--version`; one still running after 15 s counts as
started). Another version, or a copy from another installer, does not count, and
a package whose program does not start is installed again. On Windows, a
declared `version_check` (`version_check.cmd` + `version_check.parse`) decides.

When the exact package is installed and starts, the install short-circuits:

```
agentproto: 'claude-code' already installed (version 1.2.3). Pass --force to reinstall.
```

Once the steps have run, the command fails if the exact package is still missing
or does not start. `--force` skips the check and re-runs every step.

### Post-install setup

After installation, if the adapter manifest declares a `setup[]`
block, the CLI runs it. This is the same engine `agentproto setup
<slug>` invokes standalone — see [`setup.md`](./setup.md) for the
step kinds and the idempotency model.

Skip with `--skip-setup`.

## Skill install

```bash
agentproto install skill/agent-session-orchestration-agentproto
agentproto install skill/my-skill --target hermes
agentproto install skill/agentproto-pack --list
agentproto install skill/agentproto-pack --status
agentproto install skill/my-skill --pack ./my-pack --dry-run
```

Installs AIP-3 skills from a skill pack into target agents. Pack
resolution follows `--pack` first (path or pack name), then the legacy
repo-root `.skills/` glob. Without `--target`, the verb fans out to
every installed adapter that declares `metadata.skills`; pass `--target`
multiple times to install directly into known drivers (`hermes`,
`claude-code`, `claude-desktop`). `--list` prints the skills in a pack
without installing. `--out` sets the output directory for
`claude-plugin` targets (default `./agentproto-skill-plugin`).

Each target gets an install record, `.agentproto-install.json`, listing
what the installer placed (skill directories for flat-dir targets, files
for `claude-plugin`) and the pack version. A whole-pack install
(`skill/agentproto-pack`) removes what an earlier install placed and that
has since left that same pack (each recorded skill is tagged with the pack that
placed it); it never touches anything not in the record or owned by another
pack, so a skill added by hand stays. `--status` prints, per target, the installed
version (from the record) next to the available version (from the pack
already on disk; nothing is fetched) and whether the target is `current`,
`outdated`, `not-installed`, `no-record` or `untracked` (`claude-desktop`
keeps no record).

A target installed before records existed has no record (`--status` shows
`no-record`), so the first reinstall into it prunes nothing: skills that
already left the pack stay until removed by hand. From that reinstall on the
target is tracked. Removal also skips any entry with a `..` segment, a symlink on its path, or a
real path outside the target; the record is never trusted to point elsewhere. A skill linked to a source checkout is never deleted through the link, so a skill linked to a source checkout is never deleted through
the link. `--status` accepts `--target`, `--pack` and `--out`.

## Runtime profile install

```bash
agentproto install runtime-profile/standard
agentproto install runtime-profile/standard --cwd ./my-project
agentproto install runtime-profile/standard --dry-run
agentproto install runtime-profile/standard --force   # clobber user-edited files
```

Copies a declared file tree from a profile package into the current
directory (or `--cwd`). Each file has a merge strategy: `overwrite`,
`preserve`, `merge-json-deep`, `append`. The handler records what
landed in a ledger at `~/.agentproto/profiles/<name>.json`, so:

- Re-running the same version is a no-op.
- Files that match the ledger's `hashAfter` are overwritten on
  upgrade.
- Files that don't match (user-edited since last install) are
  reported as `user-edit` and left alone unless `--force`.

### `--package` and `profileAliases`

```bash
# Use a non-standard package for the profile
agentproto install runtime-profile/acme --package @acme/runtime-profile-acme

# Or set it once in config so the flag isn't needed
agentproto config set profileAliases.acme @acme/runtime-profile-acme
agentproto install runtime-profile/acme
```

Resolution order for the npm package backing a profile slug:

1. `--package <name>` (explicit override)
2. `profileAliases[<slug>]` in `~/.agentproto/config.json`
3. Default convention: `@agentproto/runtime-profile-<slug>`

See [`../concepts/runtime-profiles.md`](../concepts/runtime-profiles.md).

## Examples

```bash
# First-time setup
npm i -g @agentproto/cli
agentproto install claude-code     # runs npm i -g @agentproto/adapter-claude-code + the ACP bridge, installing `claude` too when missing
agentproto run claude-code -p "hello"   # needs a credential: see ../getting-started.md

# Multiple adapters
agentproto install hermes
agentproto install opencode
agentproto install codex

# Profile + swarm
agentproto install runtime-profile/standard
agentproto run-swarm --manifest .runtime/multi-agent.yaml --verbose
```
