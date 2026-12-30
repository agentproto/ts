# Getting started

This page takes you from a machine with nothing installed to a first agent
session. You can get there without paying or creating an account; see
[Try it for free](#try-it-for-free).

## Install

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/agentproto/ts/main/scripts/bootstrap/install.sh | bash
```

```powershell
# Windows 10/11 (PowerShell 5.1+)
irm https://raw.githubusercontent.com/agentproto/ts/main/scripts/bootstrap/install.ps1 | iex
```

The script installs Node.js if you do not have it, then the CLI, then starts
the daemon in the background. On macOS and Linux it needs neither Homebrew nor
sudo, and [`--uninstall`](#what-the-install-script-does) removes what it
installed; the Windows script has no uninstall option. Open a new terminal when
it is done.

Its closing `agentproto doctor` marks `Registered workspaces` with `✗` and
`Agent harnesses` with a warning on a new machine: they are the next steps,
not errors (`agentproto setup --yes --install-agent opencode` installs one in
the same run).

If you already have Node.js 22.19 or newer and prefer npm, run
`npm i -g @agentproto/cli` instead, and start the daemon yourself
([step 3](#3-start-the-daemon)).

## Try it for free

OpenCode can use free models with no account and no API key. The daemon must be
running: the install script starts it, and with npm you start it yourself
([step 3](#3-start-the-daemon)). In a new terminal:

```bash
agentproto install opencode        # answer No if it offers to sign in
cd /path/to/your/project
agentproto sessions start opencode --cwd . --model opencode/big-pickle --prompt "summarise this repo"
agentproto sessions                # the id of your session
agentproto sessions story <id>     # what the agent did and answered
```

`--model` picks a free one. Without it, OpenCode starts on its own default,
and the session and a warning name the model that runs. `opencode models` lists
what is available; the free ones start with `opencode/`, and most end in
`-free`. The list changes over time.
OpenCode hosts these models, so your prompt and the files the agent reads are
sent there. Read its terms before you use them on private code.

## Use Claude Code

The rest of this page uses Claude Code (`claude-code`), the adapter most people
start with. You need:

- **The coding agent itself.** agentproto starts coding agents; it does not
  ship them. `agentproto install <harness>` (step 2 below) installs that
  harness's CLI when missing — `claude-code` when `claude` is absent,
  `opencode` at the version its adapter pins. To install it yourself instead:

  ```bash
  npm i -g @anthropic-ai/claude-code
  claude          # follow its login prompt, then exit
  ```

  After installing a harness, the CLI offers interactive sign-in and prints
  the login command to run later.
- **A way to pay for the model:** a Claude subscription (Pro or Max) or an
  Anthropic API key. Step 4 shows how to hand either one to agentproto.

### Shortest path: `agentproto setup` and `agentproto doctor`

```bash
cd /path/to/your/project
agentproto setup            # guided wizard; --dry-run shows the plan and changes nothing
agentproto doctor           # read-only check, with the command that fixes each gap
```

The wizard checks what `agentproto doctor` checks and offers only what is
missing: it registers the current directory as a workspace, installs and
starts the daemon as a login service, installs agent adapters, offers to import
the logins it finds (none is selected in advance) and can store an API key, registers the agentproto MCP
server with your coding clients, installs the skill pack, offers apps from
the public catalog, and runs a short test session. Use `--skip daemon` if
you do not want a login service. See
[`verbs/setup.md`](./verbs/setup.md) and [`verbs/doctor.md`](./verbs/doctor.md).

Read step 4 below even if you use the wizard: a login it imports becomes an
auth profile, and a profile is only used when you name it.

## First session, step by step

### 1. Install the CLI

Skip this step, and step 3, if you used the install script.

```bash
npm i -g @agentproto/cli
agentproto --version
```

npm 11 or newer may warn that the install script of `node-pty` is not
allowed. That only affects PTY terminal sessions; see
[If something goes wrong](#if-something-goes-wrong).

### 2. Install the adapter

```bash
agentproto install claude-code
```

You need this once per adapter: the CLI does not include the adapter
packages. It runs `npm i -g @agentproto/adapter-claude-code`, installs the
ACP bridge (`@agentclientprotocol/claude-agent-acp`), installs the Claude
Code CLI itself when `claude` is missing, and enables the adapter. When run
interactively, it also offers to sign you in. `agentproto adapters list`
shows what is installed.

### 3. Start the daemon

```bash
agentproto serve
```

`serve` runs in the foreground and keeps that terminal busy (Ctrl-C stops
it). It listens on `http://127.0.0.1:18790` by default. Open a second
terminal for the next steps.

To run it in the background instead, install it as a service (macOS
launchd, Linux `systemd --user`, Windows Task Scheduler):

```bash
agentproto daemon install
agentproto daemon status
```

See [`verbs/serve.md`](./verbs/serve.md) and [`verbs/daemon.md`](./verbs/daemon.md).

### 4. Give claude-code a credential

A new install has none. agentproto never takes a Claude credential from
your shell environment, so the first session fails with
`missing_auth_credential` until you do **one** of the following.

**Anthropic API key.**

```bash
agentproto auth provider set anthropic <your-api-key>
```

This stores the key in `~/.agentproto/providers.json` (mode 0600) and
turns on API-key billing for claude-code (`defaults.harnesses.claude-code.auth.mode`
in `~/.agentproto/config.json`). If the daemon is running, the CLI asks it
to reload the key.

**Claude subscription, through your Claude Code login.** Log in with
`claude` first (see [Use Claude Code](#use-claude-code)), then:

```bash
agentproto config set defaults.harnesses.claude-code.auth.mode subscription
agentproto config set defaults.harnesses.claude-code.auth.source claude-code-oauth
```

At every session start agentproto reads a fresh token from the Claude Code
login (the macOS Keychain item `Claude Code-credentials`, or
`~/.claude/.credentials.json`). This bills your subscription, not API
credits.

**Claude subscription, with a long-lived token.** `claude setup-token`
prints a token. Store it in an auth profile; the command asks for the token
at a hidden prompt, so it never lands in your shell history:

```bash
claude setup-token
agentproto auth profile create my-claude anthropic --method oauth-bearer
```

Then name the profile when you start a session:
`--access-profile my-claude`.

**A login the wizard or `auth discover` found.** `agentproto setup` and
`agentproto auth profile import claude-code anthropic` turn your Claude
Code login into a profile named `claude-code-anthropic`. Name it when you
start a session: `--access-profile claude-code-anthropic`.

The daemon reads `config.json` at every session start, so these changes
need no restart.

`agentproto models` lists the models of each installed adapter. A ✓ only
means a key for that model's provider was found, in
`~/.agentproto/providers.json` or in your shell environment. It is not a
launch check: a subscription is not counted, and claude-code ignores keys
in your shell. Trust step 6, not the ✓.

### 5. Check the install

```bash
agentproto doctor
```

Most lines marked `!` or `✗` come with a `→ fix:` command. Sections
marked `(optional)` are not needed for a first session, with one
exception: `Auth (optional)` is optional for doctor, but claude-code needs
the credential from step 4. On a new install, `Registered workspaces` is marked `✗`: run its fix
(`agentproto workspace add . --slug <name>`) from your project directory.
Attach `agentproto doctor --json` to bug reports.

### 6. Start a first session

```bash
cd /path/to/your/project
agentproto sessions start claude-code --cwd . --prompt "summarise this repo"
agentproto sessions --watch            # live dashboard, q to quit
```

Add `--access-profile <id>` to `sessions start` if you chose a profile in
step 4. `agentproto sessions` lists sessions with their ids;
`agentproto sessions story <id>` prints one session's timeline, and
`agentproto sessions prompt <id> --prompt "..."` sends a follow-up. See
[`verbs/sessions.md`](./verbs/sessions.md).

## If something goes wrong

**npm warns about `node-pty` during install:**

```text
npm warn install-scripts 1 package has install scripts not yet covered by allowScripts:
npm warn install-scripts   node-pty@1.1.0 (install: node scripts/prebuild.js || node-gyp rebuild; postinstall: node scripts/post-install.js)
```

`node-pty` is an optional dependency used only for PTY terminal sessions
(`agentproto sessions terminal`); agent sessions do not need it. If
`agentproto doctor` shows `✓ Terminal sessions  available (node-pty)`,
there is nothing to do. If it shows `unavailable` and you need terminal
sessions, reinstall with the script allowed:
`npm i -g --allow-scripts=node-pty @agentproto/cli`.

**`no daemon found`:**

```text
agentproto sessions: no daemon found.
  Start one with `agentproto serve` or set AGENTPROTO_DAEMON_URL.
```

No daemon is running. Run `agentproto serve` in another terminal, or
`agentproto daemon install` (step 3).

**`doctor` says `claude` is not on PATH:**

```text
! Claude Code  ACP bridge via npx (v0.115.1, fetched on first spawn), but `claude` is not on PATH
    → fix: npm i -g @anthropic-ai/claude-code
```

The adapter is installed but Claude Code is not. Run the fix, then log in
with `claude` (see [Use Claude Code](#use-claude-code)).

**`missing_auth_credential` when starting a session:**

```text
agentproto sessions start: agent-cli 'claude-code': no billing credential configured. Set up one of:
  1. Subscription (Claude Pro/Max): install Claude Code (`npm i -g @anthropic-ai/claude-code`), run `claude` once and log in, then run `agentproto config set defaults.harnesses.claude-code.auth.source claude-code-oauth`.
  2. API key: run `agentproto auth provider set anthropic <api-key> --harness claude-code`.
API keys exported in your shell are never used.
  (agent_spawn_failed, missing_auth_credential, HTTP 500)
```

claude-code has no credential. Run one of the two commands the message
lists (the same as step 4); no daemon restart is needed.

**`Authentication required` from `agentproto run`:** same cause and same
fix as `missing_auth_credential`.

**`security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.`**
(macOS): `security` found no Claude Code login in the Keychain. `doctor`,
`setup` and `auth discover` capture this and no longer print it; agentproto
treats it as "no credential" and continues. No action needed unless you
expected a login there.

## What the install script does

Two bootstrap scripts take a fresh machine to a working agentproto (Node
check/install, the CLI, the daemon, `agentproto doctor`)
non-interactively. The commands are in [Install](#install).

Both are idempotent (safe to run twice, never downgrade an existing valid
Node) and print the manual command on every failure path. They do not install
the coding agent or give it a credential: do steps 2 and 4 above afterwards.

The macOS / linux script needs no Homebrew, no sudo and no package manager:

- **Node.** A Node already on the machine (>= 22.19, or `--min-node <v>`) is
  reused. Otherwise it downloads the pinned Node 22 LTS `.tar.gz` from
  nodejs.org into `~/.agentproto/node` and checks its SHA-256 against
  `SHASUMS256.txt` of the same version. That catches a corrupted download; it
  does not protect against a compromised nodejs.org. Alpine/musl is refused
  (the official binaries are glibc-only).
- **CLI.** `npm i -g --prefix ~/.agentproto/npm @agentproto/cli` (override with
  `AGENTPROTO_CLI_SPEC=<@agentproto/cli@version|.tgz|url>`), linked into `~/.agentproto/bin`,
  which a marked block (`# >>> agentproto >>>`) adds to PATH in your shell
  profiles. Open a new terminal afterwards. When the script installed Node, its
  npm also puts `npm i -g` packages in `~/.agentproto/npm`; your `~/.npmrc` is
  not touched, and a `prefix` set there still wins.
- **Daemon.** macOS: a launchd service (`agentproto daemon install`, running the
  prefix Node by absolute path, with the directory of `claude` on its PATH when
  found). Linux: `agentproto daemon start` (systemd `--user` if a session
  exists, otherwise a detached process with a pidfile). The script then waits
  for `http://127.0.0.1:18790/health`.
- `--app <spec> [--app-sha256 <hex>]` also runs `agentproto app install`.
- `--node-only` stops after the Node step (no CLI, no daemon, no doctor). It
  links `node`/`npm`/`npx` into `~/.agentproto/bin` when the script installed
  Node, adds the PATH block, and prints `node: <absolute path>` as the last
  stdout line. It cannot be combined with `--app` or `--uninstall`.

Remove it again with
`curl -fsSL https://raw.githubusercontent.com/agentproto/ts/main/scripts/bootstrap/install.sh | bash -s -- --uninstall`:
it removes the service, `~/.agentproto/{node,npm,bin}` and the PATH block, only
when the script itself installed them (marker
`~/.agentproto/.installed-by-bootstrap`). Your config and data in `~/.agentproto`
stay unless you add `--purge-data`.

## Call agentproto from your coding client (MCP)

The steps above have agentproto **drive** Claude Code. This section is the
other direction: your coding client calls **into** agentproto over MCP.
`agentproto setup` does it for you; here it is one verb at a time. The
daemon must be running (step 3).

### Register your workspace

A workspace is a registered project directory other verbs can target
by slug instead of by absolute path.

```bash
cd /path/to/your/project
agentproto workspace add . --slug my-project
agentproto workspace list
```

See [`verbs/workspace.md`](./verbs/workspace.md).

### Register the MCP server in Claude Code (project-scoped)

Claude Code speaks the MCP Streamable HTTP transport natively, so it
can call the daemon directly at `http://127.0.0.1:18790/mcp` — no
bridge process needed.

Project scope means the config lives in the repo and applies to every
contributor who opens it in Claude Code. Create `.mcp.json` at the
project root:

```json
{
  "mcpServers": {
    "agentproto": {
      "type": "http",
      "url": "http://127.0.0.1:18790/mcp"
    }
  }
}
```

Adjust the port if you passed `--port` to `serve`. Restart your Claude
Code session — the `agentproto` server appears in its MCP panel and
its tools become available immediately.

For Codex, Cursor, Claude Desktop, or Hermes instead — including a
user-scoped (not project-scoped) Claude Code registration — see the
full guide: [`guides/mcp-in-coding-cli.md`](./guides/mcp-in-coding-cli.md).
`agentproto install-mcp --yes` also automates this step (and the
equivalent for every other coding CLI it detects on the machine) if
you'd rather not hand-write the config.

### Verify — read-only checks

Confirm the daemon is up and the tool surface is reachable before
trusting an agent to use it. Neither command below mutates anything.

```bash
curl -s http://127.0.0.1:18790/health | python3 -m json.tool
# → { "status": "ok", "instanceId": "...", "home": "/Users/you/.agentproto", "workspace": "...", "registered": [...], "uptimeMs": ... }
```

```bash
curl -s -X POST http://127.0.0.1:18790/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \
  | grep -o '"name":"[a-z_]*"' | head -20
```

The MCP endpoint uses the Streamable HTTP transport — both
`application/json` and `text/event-stream` must be present in `Accept`
or it responds `406 Not Acceptable`.

From inside Claude Code itself: type `/mcp` in the chat input and
confirm `agentproto` is listed, or just prompt the agent — "List the
MCP tools available from agentproto."

### Install the skill pack

Skills teach the agent how to use the tools you just exposed —
orchestration patterns, session supervision, delegation conventions.

```bash
# List the skills in the pack, no writes:
agentproto install skill/agentproto-pack --list

# Install it:
agentproto install skill/agentproto-pack
```

Without `--target`, this fans out to every installed adapter that
declares a `metadata.skills` block. See
[`verbs/install.md`](./verbs/install.md#skill-install).

`agentproto setup` does all of the above in one guided pass
(`agentproto onboard` is its alias).

## What's next

- Persistent sessions you can detach + reattach:
  [`verbs/sessions.md`](./verbs/sessions.md)
- Orchestrating a multi-agent swarm from a manifest:
  [`concepts/swarms.md`](./concepts/swarms.md) +
  [`verbs/run-swarm.md`](./verbs/run-swarm.md)
- Gating whether a spawned agent may itself delegate to sub-agents:
  [`concepts/roles.md`](./concepts/roles.md)
- What a session's transcript captures and how to export it:
  [`concepts/session-transcripts.md`](./concepts/session-transcripts.md)
- Hosting your CLI for a remote agent over a tunnel:
  [`verbs/serve.md`](./verbs/serve.md) +
  [`verbs/auth.md`](./verbs/auth.md)
- Driving an adapter directly instead of being called via MCP:
  [`verbs/install.md`](./verbs/install.md) +
  [`verbs/run.md`](./verbs/run.md)
