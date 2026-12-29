/**
 * `agentproto install-mcp` — auto-register the daemon's MCP server with
 * installed coding-CLI agents (Claude Code, Cursor, Codex CLI, Claude
 * Desktop, Aider, Windsurf).
 *
 * Detects which agents are installed, ensures the daemon is running (or
 * starts it), then writes the appropriate MCP server entry into each
 * agent's config file.  Tracks what it registered in
 * `~/.agentproto/install-state.json` so `--update` and `--uninstall`
 * work precisely without clobbering user-added MCP servers.
 *
 * `--app <appId>` switches to SCOPED mode: instead of the full daemon
 * entry (`agentproto mcp-bridge`, ~100 tools), it writes
 * `agentproto mcp-app <appId>` — the curated, one-app proxy from
 * `mcp-app.ts` — for an installed app that declares the book/library
 * contract (`category: "book"` or a non-empty `library.books` in its
 * APP.md frontmatter — a convention this CLI reads directly; app has
 * no typed support for it). Only agents whose config format can
 * hold multiple named MCP entries side-by-side support this today —
 * `cursor`, `codex`, `claude-desktop`, `windsurf`. `claude`/`hermes`
 * register over HTTP through a different mechanism, and `aider`'s writer
 * assumes agentproto is its only MCP entry (see `registerAider`) and would
 * clobber siblings — all three are refused in `--app` mode.
 *
 * `--import <alias>` is the same scoped mode for ONE imported MCP server
 * (for example `bureau`): it writes an entry named after the alias that runs
 * `agentproto mcp-bridge --import <alias>`, so a stdio-only client (Codex app,
 * Claude Desktop) sees that server's native tool names. Same agent support as
 * `--app`; the alias is not checked against the daemon here (the bridge and
 * the daemon resolve it when the client starts).
 *
 * `--approvals` is a separate, Claude Desktop only mode: it prints (and with
 * `--write` adds) a second entry, `agentproto-approvals`, that dials the
 * daemon's `approval-cards` surface so Desktop can show Approve / Refuse
 * cards for pending approvals. It never starts the daemon and never touches
 * the other entries.
 *
 * Usage:
 *   agentproto install-mcp [--agent <name>...] [--all] [--yes] [--update] [--uninstall]
 *   agentproto install-mcp --dry-run [--agent claude-desktop]
 *   agentproto install-mcp --app <appId> [--agent <name>...] [--yes]
 *   agentproto install-mcp --approvals [--write]
 *   agentproto install-mcp --import <alias> [--agent <name>...] [--yes]
 *
 * Agent names: claude, cursor, codex, claude-desktop, aider, windsurf, hermes
 */

import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { spawn } from "node:child_process"
import { promises as fs, realpathSync } from "node:fs"
import { homedir, platform } from "node:os"
import { join, dirname, resolve } from "node:path"
import { parseArgs } from "node:util"
import { loadConfig } from "@agentproto/runtime/config"
import { discoverDaemon, httpGetJson } from "./_daemon-helpers.js"
import { resolveDaemonPort } from "../daemon-target.js"
import { DEFAULT_DESKTOP_SESSION_ID, DESKTOP_HOST } from "./hook-install.js"
import { findInstalledAppDir, readDeclaredCategory, readDeclaredLibraryBookIds } from "../app-serve.js"

// ── types ───────────────────────────────────────────────────────────────────

export type AgentName =
  | "claude"
  | "cursor"
  | "codex"
  | "claude-desktop"
  | "aider"
  | "hermes"
  | "windsurf"
  | "opencode"
type Transport = "http" | "stdio"

export interface InstallStateEntry {
  agent: string
  configPath: string
  transport: Transport
  registeredAt: string
  /** Present only for a scoped `--app` registration — the installed app's
   *  id, so `--update`/`--uninstall` know which named entry to touch and
   *  can tell it apart from a full-daemon registration for the same agent. */
  appId?: string
  /** Present only for a scoped `--import` registration: the import alias
   *  (or id) dialed by `agentproto mcp-bridge --import <alias>`. */
  importAlias?: string
}

export interface InstallState {
  entries: InstallStateEntry[]
}

export interface AgentDetection {
  name: AgentName
  /** Human-readable label. */
  label: string
  /** Config file path we write to. */
  configPath: string
  /** True if the agent's binary is on PATH (not just its config dir). */
  hasBinary: boolean
  /** True if the config file/dir exists. */
  hasConfig: boolean
}

// ── constants ───────────────────────────────────────────────────────────────

export const DEFAULT_PORT = 18790
export const SERVER_NAME = "agentproto"
const STATE_FILE = join(agentprotoHome(), "install-state.json")

const USAGE = `agentproto install-mcp — register the daemon's MCP server with coding CLIs

Usage:
  agentproto install-mcp [--agent <name>...] [--all] [--yes]
                          [--update] [--uninstall]
  agentproto install-mcp --dry-run [--agent claude-desktop]
  agentproto install-mcp --app <appId> [--agent <name>...] [--yes]
  agentproto install-mcp --approvals [--write]
  agentproto install-mcp --import <alias> [--agent <name>...] [--yes]

Options:
  --agent <name>   Target a specific agent (repeatable). Known: claude, cursor, codex, claude-desktop, aider, windsurf, hermes
  --all            Target all detected agents (default when no --agent given)
  --app <appId>    Scoped mode: write \`agentproto mcp-app <appId>\` instead of the full
                   daemon entry. Requires the app to be installed and declare the
                   book/library contract. Supported agents: cursor, codex, claude-desktop, windsurf.
  --import <alias> Scoped mode: write an entry named <alias> that runs
                   \`agentproto mcp-bridge --import <alias>\` (one imported MCP server, native
                   tool names, e.g. bureau). Supported agents: cursor, codex, claude-desktop, windsurf.
  --yes            Skip prompts (non-interactive; auto-confirm)
  --dry-run        Print the exact Claude Desktop entry that would be written; write nothing
  --approvals      Claude Desktop approval cards: print the \`agentproto-approvals\` entry
                   (\`agentproto mcp-bridge --surface approval-cards\`); write nothing
  --write          With --approvals: back up the Desktop config(s) (Claude/, and Claude-3p when it
                   exists), then add (only) that entry, using absolute node and cli paths
  --skip-daemon    Skip daemon discovery/start (use default port from config)
  --update         Re-run registration for previously-registered agents (e.g. after a port change)
  --uninstall      Remove only the agentproto entries we added (uses install-state.json)

Detected agents are registered with the right MCP transport:
  claude          → HTTP via \`claude mcp add --transport http --scope user\` (or .mcp.json fallback)
  cursor          → stdio entry in ~/.cursor/mcp.json
  codex           → stdio entry in ~/.codex/config.toml
  claude-desktop  → stdio entry in ~/Library/Application Support/Claude/claude_desktop_config.json
  aider           → stdio entry in ~/.aider.conf.yml
  windsurf        → stdio entry in ~/.codeium/windsurf/mcp_config.json
  hermes          → HTTP entry under mcp_servers.agentproto in ~/.hermes/config.yaml
  opencode        → remote MCP entry under mcp.servers.agentproto in ~/.config/opencode/opencode.json (plus the legacy mcp.agentproto alias)
`

const ALL_AGENTS: AgentName[] = [
  "claude",
  "cursor",
  "codex",
  "claude-desktop",
  "aider",
  "windsurf",
  "hermes",
  "opencode",
]

/** Agents whose config format can hold multiple named MCP entries
 *  side-by-side, so a scoped `--app` registration can coexist with (or
 *  without) a full-daemon one. See the file header for why the rest are
 *  excluded. */
const SCOPED_CAPABLE_AGENTS: AgentName[] = ["cursor", "codex", "claude-desktop", "windsurf"]

// ── entry point ──────────────────────────────────────────────────────────────

export async function runInstallMcp(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }

  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      agent: { type: "string", multiple: true },
      all: { type: "boolean" },
      yes: { type: "boolean" },
      update: { type: "boolean" },
      uninstall: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "skip-daemon": { type: "boolean" },
      app: { type: "string" },
      import: { type: "string" },
      approvals: { type: "boolean" },
      write: { type: "boolean" },
    },
  })

  if (values.write && !values.approvals) {
    process.stderr.write("agentproto install-mcp: --write only applies to --approvals\n")
    return 2
  }
  if (values.approvals) {
    if (values.app || values.update || values.uninstall || values["dry-run"] || values.all) {
      process.stderr.write(
        "agentproto install-mcp: --approvals can not be combined with --app, --update, --uninstall, --dry-run or --all\n",
      )
      return 2
    }
    if (values.agent && values.agent.some(a => a !== "claude-desktop")) {
      process.stderr.write("agentproto install-mcp: --approvals only supports --agent claude-desktop\n")
      return 2
    }
    return runInstallApprovals(values.write === true)
  }

  // --uninstall path
  if (values.uninstall) {
    return runUninstall()
  }

  // --update path
  if (values.update) {
    return runUpdate(values.yes === true)
  }

  // normal install path
  // 1. Detect installed agents
  const detections = await detectAgents()
  const detected = detections.filter(d => d.hasBinary || d.hasConfig)

  // --dry-run: print ONLY the exact Claude Desktop entry and write nothing.
  // Scoped to claude-desktop because it is the only agent whose entry now
  // carries a fixed shared identity; touching no state and starting no
  // daemon keeps the preview side-effect free.
  if (values["dry-run"]) {
    if (values.app) {
      process.stderr.write("agentproto install-mcp: --dry-run is not supported with --app\n")
      return 2
    }
    const desktop = detected.find(d => d.name === "claude-desktop")
    if (!desktop) {
      process.stderr.write(
        "agentproto install-mcp --dry-run: Claude Desktop is not a target on this machine; nothing to print.\n",
      )
      return 0
    }
    const port = await resolveDaemonPortReadOnly()
    const entry = buildDesktopStdioEntry(port)
    process.stdout.write(JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2) + "\n")
    return 0
  }

  if (detected.length === 0) {
    if (values.yes) {
      process.stdout.write(
        "No coding-CLI agents detected. Nothing to do.\n",
      )
      return 0
    }
    process.stdout.write(
      "No coding-CLI agents detected on this machine.\n" +
        "Install one of: claude-code, cursor, codex, claude-desktop, aider — then re-run.\n",
    )
    return 0
  }

  process.stdout.write(
    `Detected ${detected.length} agent(s):\n` +
      detected.map(d => `  • ${d.label} (${d.configPath})`).join("\n") + "\n",
  )

  // 2. Determine which agents to target
  let targets: AgentDetection[]
  if (values.agent && values.agent.length > 0) {
    const requested = new Set(values.agent)
    const unknown = [...requested].filter(a => !ALL_AGENTS.includes(a as AgentName))
    if (unknown.length > 0) {
      process.stderr.write(
        `Unknown agent(s): ${unknown.join(", ")}\n` +
          `Known agents: ${ALL_AGENTS.join(", ")}\n`,
      )
      return 2
    }
    targets = detected.filter(d => requested.has(d.name))
    if (targets.length === 0) {
      process.stderr.write(
        "None of the requested agents are detected on this machine.\n",
      )
      return 1
    }
  } else {
    // --all or default → all detected
    targets = detected
  }

  // 2a. --import: validate before touching anything.
  const scopedImport = values.import
  if (scopedImport !== undefined) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(scopedImport)) {
      process.stderr.write(
        `agentproto install-mcp: invalid --import value "${scopedImport}" (expected an import alias such as bureau)\n`,
      )
      return 2
    }
    if (values.app) {
      process.stderr.write("agentproto install-mcp: --import can not be combined with --app\n")
      return 2
    }
    if (values["dry-run"]) {
      process.stderr.write("agentproto install-mcp: --dry-run is not supported with --import\n")
      return 2
    }
  }

  // 2b. --app / --import: scope registration to one installed app's mcp-app proxy
  // instead of the full daemon entry.
  const scopedAppId = values.app
  if (scopedAppId) {
    const appDir = findInstalledAppDir(scopedAppId)
    if (!appDir) {
      process.stderr.write(
        `agentproto install-mcp: no installed app "${scopedAppId}" — run \`agentproto app install <dir>\` first.\n`,
      )
      return 1
    }
    const [category, bookIds] = await Promise.all([
      readDeclaredCategory(appDir),
      readDeclaredLibraryBookIds(appDir),
    ])
    const eligible = category === "book" || bookIds.length > 0
    if (!eligible) {
      process.stderr.write(
        `agentproto install-mcp: app "${scopedAppId}" has no book/library contract ` +
          `(category: "book" or a non-empty library.books in APP.md) — --app mode scopes a ` +
          "buyer-facing MCP entry to a book bundle's curated tools.\n",
      )
      return 1
    }

    if (values.agent && values.agent.length > 0) {
      const unsupported = targets.filter((t) => !SCOPED_CAPABLE_AGENTS.includes(t.name))
      if (unsupported.length > 0) {
        process.stderr.write(
          `agentproto install-mcp: --app is not supported for ${unsupported.map((t) => t.name).join(", ")} ` +
            `(scoped mode supports: ${SCOPED_CAPABLE_AGENTS.join(", ")}).\n`,
        )
        return 2
      }
    } else {
      const excluded = targets.filter((t) => !SCOPED_CAPABLE_AGENTS.includes(t.name))
      targets = targets.filter((t) => SCOPED_CAPABLE_AGENTS.includes(t.name))
      if (excluded.length > 0) {
        process.stdout.write(
          `Skipping ${excluded.map((t) => t.label).join(", ")} for --app mode ` +
            `(scoped mode supports: ${SCOPED_CAPABLE_AGENTS.join(", ")}).\n`,
        )
      }
      if (targets.length === 0) {
        process.stdout.write("No scoped-capable agents detected. Nothing to do.\n")
        return 0
      }
    }
  }

  if (scopedImport !== undefined) {
    if (values.agent && values.agent.length > 0) {
      const unsupported = targets.filter((t) => !SCOPED_CAPABLE_AGENTS.includes(t.name))
      if (unsupported.length > 0) {
        process.stderr.write(
          `agentproto install-mcp: --import is not supported for ${unsupported.map((t) => t.name).join(", ")} ` +
            `(scoped mode supports: ${SCOPED_CAPABLE_AGENTS.join(", ")}).\n`,
        )
        return 2
      }
    } else {
      targets = targets.filter((t) => SCOPED_CAPABLE_AGENTS.includes(t.name))
      if (targets.length === 0) {
        process.stdout.write("No scoped-capable agents detected. Nothing to do.\n")
        return 0
      }
    }
  }

  // 3. Ensure the daemon is running (unless --skip-daemon)
  const skipDaemon = values["skip-daemon"] === true
  let port = DEFAULT_PORT

  if (!skipDaemon) {
    const daemonPort = await ensureDaemon(values.yes === true)
    if (daemonPort === null) {
      process.stderr.write(
        "Could not find or start the daemon. Run `agentproto serve` manually, then re-run `agentproto install-mcp`.\n",
      )
      return 1
    }
    port = daemonPort
  } else {
    // Try to read port from config / AGENTPROTO_DAEMON_PORT
    const cfg = await loadConfig()
    try {
      port = resolveDaemonPort({ env: process.env, ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}) }).port
    } catch {
      port = cfg.daemon?.port ?? DEFAULT_PORT
    }
  }

  // 4. Register each target
  const state = await loadInstallState()
  const results: string[] = []

  for (const target of targets) {
    try {
      const entry = scopedImport !== undefined
        ? await registerAgentImport(target, scopedImport, port)
        : scopedAppId
        ? await registerAgentScoped(target, scopedAppId, port, values.yes === true)
        : await registerAgent(target, port, values.yes === true)
      if (entry) {
        // Replace any existing entry for this agent + scope (a full-daemon
        // entry and one-or-more scoped `--app` entries for the same agent
        // are distinct entries, keyed by appId).
        const existingIdx = state.entries.findIndex(
          e =>
            e.agent === target.name &&
            (e.appId ?? null) === (scopedAppId ?? null) &&
            (e.importAlias ?? null) === (scopedImport ?? null),
        )
        if (existingIdx >= 0) {
          state.entries[existingIdx] = entry
        } else {
          state.entries.push(entry)
        }
        results.push(
          `  ✓ ${target.label} — ${entry.transport} → ${entry.configPath}`,
        )
      }
    } catch (err) {
      results.push(
        `  ✗ ${target.label} — ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  await saveInstallState(state)

  // 5. Summary
  process.stdout.write("\nRegistration summary:\n")
  for (const r of results) process.stdout.write(r + "\n")

  const registered = results.filter(r => r.includes("✓"))
  if (registered.length > 0) {
    process.stdout.write(
      "\nRestart your CLI agent(s) to pick up the new MCP server.\n",
    )
    if (results.some((r) => r.includes("✓ OpenCode"))) {
      process.stdout.write("Verify OpenCode sees it: opencode mcp list\n")
    }
  }

  return results.some((r) => r.includes("✗")) ? 1 : 0
}

/** The daemon port without starting anything: a running daemon's, else the
 *  configured one, else the default. */
async function resolveDaemonPortReadOnly(): Promise<number> {
  let foundUrl: string | undefined
  try {
    foundUrl = (await discoverDaemon()).found?.url
  } catch {
    foundUrl = undefined
  }
  if (foundUrl) return extractPort(foundUrl)
  const cfg = await loadConfig()
  try {
    return resolveDaemonPort({ env: process.env, ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}) }).port
  } catch {
    return cfg.daemon?.port ?? DEFAULT_PORT
  }
}

// ── --approvals ──────────────────────────────────────────────────────────────

/** Key of the second Claude Desktop entry (the approval cards surface). */
export const APPROVALS_SERVER_NAME = "agentproto-approvals"

/** Absolute node + absolute path of the running cli script. A GUI app does
 *  not inherit the shell PATH and the `agentproto` bin is
 *  `#!/usr/bin/env node`, so under nvm a bare `agentproto` entry never starts
 *  when Claude Desktop is launched from the Dock. Falls back to the bare bin
 *  when the running script is unknown. */
function approvalsLauncher(): { command: string; args: string[] } {
  const script = process.argv[1]
  if (script === undefined || script === "") return { command: "agentproto", args: [] }
  let resolved: string
  try {
    resolved = realpathSync(script)
  } catch {
    resolved = resolve(script)
  }
  return { command: process.execPath, args: [resolved] }
}

/** The Desktop entry for the approval cards. No `callerSessionId` anywhere:
 *  the daemon refuses the cards surface to any identified session. The URL
 *  env var is set only off the default port, where the bridge's own default
 *  would dial the wrong daemon. */
export function buildApprovalsDesktopEntry(port: number = DEFAULT_PORT): Record<string, unknown> {
  const launcher = approvalsLauncher()
  return {
    command: launcher.command,
    args: [...launcher.args, "mcp-bridge", "--surface", "approval-cards"],
    ...(port === DEFAULT_PORT ? {} : { env: { AGENTPROTO_MCP_URL: `http://127.0.0.1:${port}/mcp` } }),
  }
}

/** Indent unit of a JSON file (first indented line), 2 spaces when unknown. */
function detectJsonIndent(raw: string): string {
  const match = raw.match(/^([ \t]+)\S/m)
  return match ? match[1]! : "  "
}

type ApprovalsWriteResult = "written" | "unchanged" | "failed"

/** Add (only) the approvals entry to one Desktop config: parse, back up, then
 *  rewrite with the file's own indent. Everything else stays as it was. */
async function writeApprovalsEntry(configPath: string, entry: Record<string, unknown>): Promise<ApprovalsWriteResult> {
  let raw: string | undefined
  try {
    raw = await fs.readFile(configPath, "utf8")
  } catch {
    raw = undefined
  }

  let config: Record<string, unknown> = {}
  if (raw !== undefined && raw.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
      config = parsed as Record<string, unknown>
    } catch {
      process.stderr.write(
        `agentproto install-mcp --approvals --write: ${configPath} is not a JSON object; left untouched.\n`,
      )
      return "failed"
    }
  }
  if (config.mcpServers !== undefined && (config.mcpServers === null || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers))) {
    process.stderr.write(
      `agentproto install-mcp --approvals --write: mcpServers in ${configPath} is not an object; left untouched.\n`,
    )
    return "failed"
  }
  const servers = (config.mcpServers ?? {}) as Record<string, unknown>

  if (JSON.stringify(servers[APPROVALS_SERVER_NAME]) === JSON.stringify(entry)) {
    process.stdout.write(`\n${APPROVALS_SERVER_NAME} is already in ${configPath}; nothing to do.\n`)
    return "unchanged"
  }

  if (raw !== undefined) {
    const backupPath = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`
    await fs.copyFile(configPath, backupPath)
    process.stdout.write(`\nBacked up ${configPath} to ${backupPath}\n`)
  }

  const next = { ...config, mcpServers: { ...servers, [APPROVALS_SERVER_NAME]: entry } }
  await fs.mkdir(dirname(configPath), { recursive: true })
  await fs.writeFile(
    configPath,
    JSON.stringify(next, null, raw !== undefined ? detectJsonIndent(raw) : 2) + "\n",
    "utf8",
  )
  process.stdout.write(`Added ${APPROVALS_SERVER_NAME} to ${configPath}.\n`)
  return "written"
}

async function runInstallApprovals(write: boolean): Promise<number> {
  const port = await resolveDaemonPortReadOnly()
  const entry = buildApprovalsDesktopEntry(port)
  process.stdout.write(
    JSON.stringify({ mcpServers: { [APPROVALS_SERVER_NAME]: entry } }, null, 2) + "\n",
  )
  if (!write) return 0

  // Both Desktop profiles: `Claude/` (created when Desktop is installed) and
  // the Claude-3p profile (only when its config already exists).
  const targets: string[] = []
  const desktop = await detectAgent("claude-desktop")
  if (desktop) targets.push(desktop.configPath)
  const thirdParty = desktopThirdPartyConfigPath()
  if (platform() === "darwin" && (await fileExists(thirdParty))) targets.push(thirdParty)
  if (targets.length === 0) {
    process.stderr.write(
      "agentproto install-mcp --approvals --write: Claude Desktop was not found on this machine; nothing written.\n",
    )
    return 1
  }

  let failed = false
  let written = false
  for (const configPath of targets) {
    const result = await writeApprovalsEntry(configPath, entry)
    if (result === "failed") failed = true
    if (result === "written") written = true
  }
  if (written) {
    process.stdout.write(
      "Quit Claude completely (Cmd+Q) BEFORE running this, or run it again after quitting (Claude rewrites its config when it quits and drops entries added meanwhile); then reopen Claude.\n",
    )
  }
  return failed ? 1 : 0
}

// ── --uninstall ──────────────────────────────────────────────────────────────

async function runUninstall(): Promise<number> {
  const state = await loadInstallState()
  if (state.entries.length === 0) {
    process.stdout.write("No agentproto MCP registrations to remove.\n")
    return 0
  }

  process.stdout.write(
    `Removing ${state.entries.length} registration(s):\n`,
  )

  for (const entry of state.entries) {
    try {
      await unregisterAgent(entry)
      process.stdout.write(`  ✓ ${entry.agent} — removed from ${entry.configPath}\n`)
    } catch (err) {
      process.stdout.write(
        `  ✗ ${entry.agent} — ${err instanceof Error ? err.message : String(err)}\n`,
      )
    }
  }

  // Clear the state
  await saveInstallState({ entries: [] })
  process.stdout.write(
    "\nRestart your CLI agent(s) to drop the MCP server.\n",
  )
  return 0
}

// ── --update ─────────────────────────────────────────────────────────────────

async function runUpdate(yes: boolean): Promise<number> {
  const state = await loadInstallState()
  if (state.entries.length === 0) {
    process.stdout.write(
      "No previous registrations found. Run `agentproto install-mcp` first.\n",
    )
    return 0
  }

  // Ensure daemon is running to get the current port
  const daemonPort = await ensureDaemon(yes)
  if (daemonPort === null) {
    process.stderr.write(
      "Could not find or start the daemon. Run `agentproto serve` manually, then re-run `agentproto install-mcp --update`.\n",
    )
    return 1
  }

  process.stdout.write(
    `Updating ${state.entries.length} registration(s) to port ${daemonPort}:\n`,
  )

  let failed = false
  for (const entry of state.entries) {
    const detection = await detectAgent(entry.agent as AgentName)
    if (!detection) {
      process.stdout.write(
        `  ⊘ ${entry.agent} — no longer detected, skipping\n`,
      )
      continue
    }
    try {
      const updated = entry.importAlias
        ? await registerAgentImport(detection, entry.importAlias, daemonPort)
        : entry.appId
        ? await registerAgentScoped(detection, entry.appId, daemonPort, yes)
        : await registerAgent(detection, daemonPort, yes)
      if (updated) {
        const idx = state.entries.findIndex(
          e =>
            e.agent === entry.agent &&
            (e.appId ?? null) === (entry.appId ?? null) &&
            (e.importAlias ?? null) === (entry.importAlias ?? null),
        )
        if (idx >= 0) state.entries[idx] = updated
        process.stdout.write(
          `  ✓ ${entry.agent} — updated → ${updated.configPath}\n`,
        )
      }
    } catch (err) {
      failed = true
      process.stdout.write(
        `  ✗ ${entry.agent} — ${err instanceof Error ? err.message : String(err)}\n`,
      )
    }
  }

  await saveInstallState(state)
  process.stdout.write(
    "\nRestart your CLI agent(s) to pick up the updated MCP server.\n",
  )
  return failed ? 1 : 0
}

// ── agent detection ─────────────────────────────────────────────────────────

export async function detectAgents(): Promise<AgentDetection[]> {
  const results: AgentDetection[] = []
  for (const name of ALL_AGENTS) {
    const detection = await detectAgent(name)
    if (detection) results.push(detection)
  }
  return results
}

async function detectAgent(name: AgentName): Promise<AgentDetection | null> {
  const home = homedir()
  switch (name) {
    case "claude": {
      const configPath = join(home, ".claude.json")
      const hasBinary = await isBinaryOnPath("claude")
      const hasConfig = await fileExists(configPath) || await fileExists(join(process.cwd(), ".mcp.json"))
      if (!hasBinary && !hasConfig) return null
      return { name, label: "Claude Code", configPath, hasBinary, hasConfig }
    }
    case "cursor": {
      const configPath = join(home, ".cursor", "mcp.json")
      const hasConfig = await fileExists(configPath) || await dirExists(join(home, ".cursor"))
      if (!hasConfig && !await dirExists(join(process.cwd(), ".cursor"))) return null
      return { name, label: "Cursor", configPath, hasBinary: false, hasConfig }
    }
    case "codex": {
      const configPath = join(home, ".codex", "config.toml")
      const hasBinary = await isBinaryOnPath("codex")
      const hasConfig = await fileExists(configPath)
      if (!hasBinary && !hasConfig) return null
      return { name, label: "Codex CLI", configPath, hasBinary, hasConfig }
    }
    case "claude-desktop": {
      if (platform() !== "darwin") return null
      const configPath = join(
        home,
        "Library",
        "Application Support",
        "Claude",
        "claude_desktop_config.json",
      )
      const hasConfig = await fileExists(configPath)
      if (!hasConfig && !await dirExists(dirname(configPath))) return null
      return { name, label: "Claude Desktop", configPath, hasBinary: false, hasConfig }
    }
    case "aider": {
      const configPath = join(home, ".aider.conf.yml")
      const hasBinary = await isBinaryOnPath("aider")
      const hasConfig = await fileExists(configPath) || await fileExists(join(process.cwd(), ".aider.conf.yml"))
      if (!hasBinary && !hasConfig) return null
      return { name, label: "Aider", configPath, hasBinary, hasConfig }
    }
    case "hermes": {
      const configPath = join(home, ".hermes", "config.yaml")
      const hasBinary = await isBinaryOnPath("hermes")
      const hasConfig = await fileExists(configPath)
      if (!hasBinary && !hasConfig) return null
      return { name, label: "Hermes", configPath, hasBinary, hasConfig }
    }
    case "windsurf": {
      // Windsurf is an editor (Cascade), not a standalone CLI binary — same
      // detection shape as cursor: config file/dir presence only. Path
      // verified against current docs: docs.windsurf.com/windsurf/cascade/mcp
      // (redirects to docs.devin.ai/desktop/cascade/mcp) — NOT the shorter
      // `~/.codeium/mcp_config.json` some third-party guides use.
      const configPath = join(home, ".codeium", "windsurf", "mcp_config.json")
      const hasConfig =
        (await fileExists(configPath)) || (await dirExists(join(home, ".codeium", "windsurf")))
      if (!hasConfig) return null
      return { name, label: "Windsurf", configPath, hasBinary: false, hasConfig }
    }
    case "opencode": {
      // OpenCode's global config is `~/.config/opencode/opencode.json` OR
      // `opencode.jsonc` (verified against the installed CLI + published
      // docs, opencode.ai/docs/config/) — configs from every loaded source
      // are MERGED, not exclusive-replace, so writing the plain `.json` twin
      // alongside an existing `.jsonc` is safe (no conflict, just another
      // merged source). We always register into `.json` — see
      // `registerOpencode` — but detect either.
      const configDir = join(home, ".config", "opencode")
      const configPath = join(configDir, "opencode.json")
      const hasBinary = await isBinaryOnPath("opencode")
      const hasConfig =
        (await fileExists(configPath)) ||
        (await fileExists(join(configDir, "opencode.jsonc"))) ||
        (await dirExists(configDir))
      if (!hasBinary && !hasConfig) return null
      return { name, label: "OpenCode", configPath, hasBinary, hasConfig }
    }
  }
}

// ── registration inspection (read-only) ─────────────────────────────────────

/** What an agent's config file says about the full-daemon agentproto entry. */
export interface McpRegistrationInspection {
  /** The `agentproto` server entry is present in the config. */
  present: boolean
  /** The daemon URL the entry points at, when it pins one explicitly — the
   *  HTTP `url` (claude / hermes) or a stdio entry's `AGENTPROTO_MCP_URL`
   *  env. Absent ⇒ the bridge follows `daemon.port` from config. */
  url?: string
}

function findEnvUrl(text: string): string | undefined {
  const m = text.match(/AGENTPROTO_MCP_URL["']?\s*[:=]\s*["']?([^"'\s,}]+)/)
  return m?.[1]
}

/**
 * Read-only mirror of the writers below: does `content` (the text of
 * `agent`'s config file) still hold the `agentproto` entry we register, and
 * which URL does it pin? Used by `agentproto doctor` to verify
 * install-state.json against the real config, since users edit configs.
 */
export function inspectMcpRegistration(
  agent: AgentName,
  content: string,
): McpRegistrationInspection {
  switch (agent) {
    case "claude":
    case "cursor":
    case "claude-desktop":
    case "windsurf": {
      let parsed: unknown
      try {
        parsed = JSON.parse(content)
      } catch {
        return { present: false }
      }
      if (typeof parsed !== "object" || parsed === null) return { present: false }
      const servers: unknown = Reflect.get(parsed, "mcpServers")
      if (typeof servers !== "object" || servers === null) return { present: false }
      const entry: unknown = Reflect.get(servers, SERVER_NAME)
      if (typeof entry !== "object" || entry === null) return { present: false }
      const url: unknown = Reflect.get(entry, "url")
      if (typeof url === "string") return { present: true, url }
      const envUrl = findEnvUrl(JSON.stringify(Reflect.get(entry, "env") ?? {}))
      return envUrl ? { present: true, url: envUrl } : { present: true }
    }
    case "codex": {
      const header = `[mcp_servers.${SERVER_NAME}]`
      const start = content.indexOf(header)
      if (start === -1) return { present: false }
      const rest = content.slice(start + header.length)
      const next = rest.search(/^\[/m)
      const block = next === -1 ? rest : rest.slice(0, next)
      const envUrl = findEnvUrl(block)
      return envUrl ? { present: true, url: envUrl } : { present: true }
    }
    case "opencode": {
      let parsed: unknown
      try {
        parsed = JSON.parse(content)
      } catch {
        return { present: false }
      }
      if (typeof parsed !== "object" || parsed === null) return { present: false }
      const mcp: unknown = Reflect.get(parsed, "mcp")
      if (typeof mcp !== "object" || mcp === null) return { present: false }
      // OpenCode 2.x reads `mcp.servers.<name>`; the legacy top-level
      // `mcp.<name>` is not seen by the current CLI.
      const servers: unknown = Reflect.get(mcp, "servers")
      const entry: unknown =
        typeof servers === "object" && servers !== null
          ? Reflect.get(servers, SERVER_NAME)
          : undefined
      if (typeof entry !== "object" || entry === null) return { present: false }
      const url: unknown = Reflect.get(entry, "url")
      return typeof url === "string" ? { present: true, url } : { present: true }
    }
    case "aider":
    case "hermes": {
      const lines = content.split("\n")
      const top = lines.findIndex(l => /^mcp_servers:\s*$/.test(l))
      if (top === -1) return { present: false }
      let i = top + 1
      let entryIndent = -1
      for (; i < lines.length; i++) {
        const line = lines[i] ?? ""
        if (/^\S/.test(line)) return { present: false }
        const m = line.match(/^(\s+)agentproto:\s*$/)
        if (m?.[1]) {
          entryIndent = m[1].length
          break
        }
      }
      if (entryIndent === -1) return { present: false }
      const body: string[] = []
      for (i += 1; i < lines.length; i++) {
        const line = lines[i] ?? ""
        if (line.trim() === "") continue
        const indent = line.length - line.trimStart().length
        if (indent <= entryIndent) break
        body.push(line)
      }
      const text = body.join("\n")
      const url = text.match(/^\s+url:\s*["']?([^"'\s]+)/m)?.[1] ?? findEnvUrl(text)
      return url ? { present: true, url } : { present: true }
    }
  }
}

// ── registration ────────────────────────────────────────────────────────────

/** The Chat tab's shared MCP URL. Every Claude Desktop chat uses this ONE
 *  anonymous identity so they all share an inbox; the identity is declared,
 *  not proven (any local process can claim it). */
export function desktopMcpUrl(port: number = DEFAULT_PORT): string {
  return `http://127.0.0.1:${port}/mcp?callerSessionId=${encodeURIComponent(DEFAULT_DESKTOP_SESSION_ID)}&host=${DESKTOP_HOST}`
}

/** The exact stdio entry written for Claude Desktop, shared by the real
 *  write path and `--dry-run` so the printed entry cannot drift. Unlike the
 *  other stdio agents, the url env var is ALWAYS set (even on the default
 *  port) so the bridge connects as the shared Chat-tab identity. */
export function buildDesktopStdioEntry(port: number = DEFAULT_PORT): Record<string, unknown> {
  return {
    command: "agentproto",
    args: ["mcp-bridge"],
    env: { AGENTPROTO_MCP_URL: desktopMcpUrl(port) },
  }
}

/** Config of the second Claude Desktop profile ("Claude-3p"). It has its own
 *  `claude_desktop_config.json`, so an entry written only to `Claude/` leaves
 *  that profile's Chat tab on whatever it had (no shared identity, hence the
 *  anonymous `claude-code` sender). */
export function desktopThirdPartyConfigPath(home: string = homedir()): string {
  return join(home, "Library", "Application Support", "Claude-3p", "claude_desktop_config.json")
}

/** Write the shared-identity entry into the Claude-3p profile, only when that
 *  profile already has a config file (never create the profile). Best effort:
 *  a failure here must not fail the main install. */
export async function registerDesktopThirdPartyProfile(
  entry: Record<string, unknown>,
  configPath: string = desktopThirdPartyConfigPath(),
): Promise<boolean> {
  if (platform() !== "darwin" || !(await fileExists(configPath))) return false
  try {
    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>
    const servers =
      typeof config.mcpServers === "object" && config.mcpServers !== null
        ? (config.mcpServers as Record<string, unknown>)
        : {}
    servers[SERVER_NAME] = entry
    config.mcpServers = servers
    await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf8")
    process.stdout.write(`  ✓ claude-desktop (Claude-3p profile) → ${configPath}\n`)
    return true
  } catch (err) {
    process.stdout.write(
      `  ✗ claude-desktop (Claude-3p profile) — ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return false
  }
}

async function registerAgent(
  detection: AgentDetection,
  port: number,
  _yes: boolean,
): Promise<InstallStateEntry | null> {
  const mcpUrl = `http://127.0.0.1:${port}/mcp`
  const stdioEnv: Record<string, string> =
    port === DEFAULT_PORT ? {} : { AGENTPROTO_MCP_URL: mcpUrl }

  switch (detection.name) {
    case "claude":
      return registerClaude(detection, port, mcpUrl)
    case "cursor":
      return registerStdioJson(detection, "cursor", stdioEnv)
    case "codex":
      return registerCodex(detection, stdioEnv)
    case "claude-desktop": {
      const entry = buildDesktopStdioEntry(port)
      await registerDesktopThirdPartyProfile(entry)
      return registerStdioJson(detection, "claude-desktop", stdioEnv, { entry })
    }
    case "aider":
      return registerAider(detection, stdioEnv)
    case "hermes":
      return registerHermes(detection, mcpUrl)
    case "windsurf":
      return registerStdioJson(detection, "windsurf", stdioEnv)
    case "opencode":
      return registerOpencode(detection, mcpUrl)
  }
}

/** Sanitize an appId down to a TOML-bare-key/JSON-key-safe suffix for a
 *  scoped entry's mcpServers/[mcp_servers.*] key. */
function scopedServerKey(appId: string): string {
  return `agentproto-app-${appId.replace(/[^A-Za-z0-9_-]/g, "-")}`
}

/** The mcpServers/[mcp_servers.*] key a state entry was written under —
 *  `SERVER_NAME` for a full-daemon registration, `scopedServerKey(appId)`
 *  for a scoped `--app` one. Derived rather than stored so old
 *  (pre-`appId`) state entries still resolve correctly. */
function serverKeyFor(appId?: string, importAlias?: string): string {
  if (importAlias) return importAlias
  return appId ? scopedServerKey(appId) : SERVER_NAME
}

/** `--import` counterpart of `registerAgentScoped`: an entry named after the
 *  alias that runs `agentproto mcp-bridge --import <alias>`. */
async function registerAgentImport(
  detection: AgentDetection,
  importAlias: string,
  port: number,
): Promise<InstallStateEntry | null> {
  const serverKey = importAlias
  const args = ["mcp-bridge", "--import", importAlias]
  const env: Record<string, string> =
    port === DEFAULT_PORT ? {} : { AGENTPROTO_MCP_URL: `http://127.0.0.1:${port}/mcp` }
  let entry: InstallStateEntry
  switch (detection.name) {
    case "cursor":
    case "claude-desktop":
    case "windsurf":
      entry = await registerStdioJson(detection, detection.name, env, { serverKey, args })
      break
    case "codex":
      entry = await registerCodex(detection, env, { serverKey, args })
      break
    default:
      throw new Error(`agentproto mcp-bridge --import is not supported for "${detection.name}".`)
  }
  return { ...entry, importAlias }
}

/** Scoped counterpart of `registerAgent`: writes `agentproto mcp-app <appId>`
 *  under a distinct, app-specific server key instead of the full-daemon
 *  `mcp-bridge` entry, for the agents whose config format supports holding
 *  multiple named MCP entries at once (see `SCOPED_CAPABLE_AGENTS`). */
async function registerAgentScoped(
  detection: AgentDetection,
  appId: string,
  port: number,
  _yes: boolean,
): Promise<InstallStateEntry | null> {
  const serverKey = scopedServerKey(appId)
  const args = ["mcp-app", appId]
  const env: Record<string, string> =
    port === DEFAULT_PORT ? {} : { AGENTPROTO_DAEMON_URL: `http://127.0.0.1:${port}` }

  switch (detection.name) {
    case "cursor":
    case "claude-desktop":
    case "windsurf":
      return registerStdioJson(detection, detection.name, env, { serverKey, args, appId })
    case "codex":
      return registerCodex(detection, env, { serverKey, args, appId })
    case "claude":
    case "aider":
    case "hermes":
    case "opencode":
      // Unreachable: callers filter targets to SCOPED_CAPABLE_AGENTS before
      // calling this function (see the --app handling in runInstallMcp).
      throw new Error(`agentproto mcp-app scoped mode is not supported for "${detection.name}".`)
  }
}

/** Claude Code: prefer `claude mcp add --transport http --scope user`, fall back to .mcp.json */
async function registerClaude(
  detection: AgentDetection,
  port: number,
  mcpUrl: string,
): Promise<InstallStateEntry> {
  if (detection.hasBinary) {
    // Shell out to `claude mcp add` — self-healing against config format drift.
    const result = await runCommand("claude", [
      "mcp", "add",
      "--transport", "http",
      "--scope", "user",
      SERVER_NAME,
      mcpUrl,
    ])
    if (result.code === 0) {
      return {
        agent: "claude",
        configPath: detection.configPath,
        transport: "http",
        registeredAt: new Date().toISOString(),
      }
    }
    // Fall through to .mcp.json fallback on non-zero exit
    process.stderr.write(
      `  \`claude mcp add\` exited ${result.code}: ${result.stderr}\n` +
        `  Falling back to writing .mcp.json\n`,
    )
  }

  // Fallback: write/merge .mcp.json
  const mcpJsonPath = join(process.cwd(), ".mcp.json")
  let config: Record<string, unknown> = {}
  try {
    const raw = await fs.readFile(mcpJsonPath, "utf8")
    config = JSON.parse(raw) as Record<string, unknown>
  } catch {
    // File doesn't exist — start fresh
  }
  if (!config.mcpServers || typeof config.mcpServers !== "object") {
    config.mcpServers = {}
  }
  const servers = config.mcpServers as Record<string, unknown>
  servers[SERVER_NAME] = { type: "http", url: mcpUrl }
  await fs.writeFile(mcpJsonPath, JSON.stringify(config, null, 2) + "\n", "utf8")

  return {
    agent: "claude",
    configPath: mcpJsonPath,
    transport: "http",
    registeredAt: new Date().toISOString(),
  }
}

/** Cursor / Claude Desktop / Windsurf: write/merge stdio entry into JSON
 *  config. `opts` lets a scoped `--app` registration write under a distinct
 *  key with `mcp-app <appId>` args instead of the default full-daemon entry. */
async function registerStdioJson(
  detection: AgentDetection,
  agentName: string,
  env: Record<string, string>,
  opts?: { serverKey?: string; args?: string[]; appId?: string; entry?: Record<string, unknown> },
): Promise<InstallStateEntry> {
  const configPath = detection.configPath
  let config: Record<string, unknown> = {}

  try {
    const raw = await fs.readFile(configPath, "utf8")
    config = JSON.parse(raw) as Record<string, unknown>
  } catch {
    // File doesn't exist — start fresh
  }

  if (!config.mcpServers || typeof config.mcpServers !== "object") {
    config.mcpServers = {}
  }
  const servers = config.mcpServers as Record<string, Record<string, unknown>>
  servers[opts?.serverKey ?? SERVER_NAME] = opts?.entry ?? {
    command: "agentproto",
    args: opts?.args ?? ["mcp-bridge"],
    env,
  }

  await fs.mkdir(dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf8")

  return {
    agent: agentName,
    configPath,
    transport: "stdio",
    registeredAt: new Date().toISOString(),
    ...(opts?.appId ? { appId: opts.appId } : {}),
  }
}

/** Codex: write/merge [mcp_servers.agentproto] into config.toml. `opts` lets
 *  a scoped `--app` registration write under a distinct table name with
 *  `mcp-app <appId>` args instead of the default full-daemon entry. */
async function registerCodex(
  detection: AgentDetection,
  env: Record<string, string>,
  opts?: { serverKey?: string; args?: string[]; appId?: string },
): Promise<InstallStateEntry> {
  const configPath = detection.configPath
  const serverKey = opts?.serverKey ?? SERVER_NAME
  let content = ""
  try {
    content = await fs.readFile(configPath, "utf8")
  } catch {
    // File doesn't exist — start fresh
  }

  // Remove any existing [mcp_servers.<serverKey>] block
  content = removeTomlTable(content, `mcp_servers.${serverKey}`)

  // Append the new block. Env values (e.g. a "http://host:port" URL) carry
  // colons, so they're rendered as a TOML inline table of quoted strings
  // rather than JSON.stringify()'d and colon-substituted — a naive `:` → `
  // = ` replace across the whole JSON blob mangles any colon inside a
  // value, not just the key/value separator.
  const envLine = Object.keys(env).length > 0
    ? `env = { ${Object.entries(env)
        .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
        .join(", ")} }\n`
    : ""
  const argsToml = JSON.stringify(opts?.args ?? ["mcp-bridge"])
  const block = `\n[mcp_servers.${serverKey}]\ncommand = "agentproto"\nargs = ${argsToml}\n${envLine}`

  content = content.trimEnd() + "\n" + block

  await fs.mkdir(dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, content, "utf8")

  return {
    agent: "codex",
    configPath,
    transport: "stdio",
    registeredAt: new Date().toISOString(),
    ...(opts?.appId ? { appId: opts.appId } : {}),
  }
}

/** Aider: write/merge mcp_servers into .aider.conf.yml */
async function registerAider(
  detection: AgentDetection,
  env: Record<string, string>,
): Promise<InstallStateEntry> {
  const configPath = detection.configPath
  let content = ""
  try {
    content = await fs.readFile(configPath, "utf8")
  } catch {
    // File doesn't exist — start fresh
  }

  // Remove any existing mcp_servers block (simple approach for YAML-ish config)
  content = removeYamlKey(content, "mcp_servers")

  // Append the new block
  const envStr = Object.keys(env).length > 0
    ? `    env:\n${Object.entries(env).map(([k, v]) => `      ${k}: ${v}`).join("\n")}\n`
    : ""
  const block = `\nmcp_servers:\n  ${SERVER_NAME}:\n    command: agentproto\n    args:\n      - mcp-bridge\n${envStr}`

  content = content.trimEnd() + "\n" + block

  await fs.mkdir(dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, content, "utf8")

  return {
    agent: "aider",
    configPath,
    transport: "stdio",
    registeredAt: new Date().toISOString(),
  }
}

/**
 * Hermes: surgically add `mcp_servers.agentproto` (HTTP) to ~/.hermes/config.yaml.
 *
 * Unlike aider (where agentproto is typically the only server, so a
 * remove-and-append is safe), a real hermes config carries other MCP servers
 * (bureau, acme, …) under `mcp_servers:`. We therefore edit surgically and
 * preserve every sibling + the rest of the hand-maintained file.
 */
async function registerHermes(
  detection: AgentDetection,
  mcpUrl: string,
): Promise<InstallStateEntry | null> {
  const configPath = detection.configPath
  let content: string
  try {
    content = await fs.readFile(configPath, "utf8")
  } catch {
    // Hermes generates config.yaml on first run; we don't synthesise a
    // full config from scratch.
    process.stderr.write(
      `  ⊘ Hermes — ${configPath} not found; run hermes once to generate it, then re-run.\n`,
    )
    return null
  }

  const updated = upsertHermesMcpServer(content, SERVER_NAME, mcpUrl)
  if (updated !== content) {
    // Back up the hand-maintained config before rewriting it.
    try {
      await fs.copyFile(configPath, `${configPath}.bak`)
    } catch {
      // best-effort backup
    }
    await fs.writeFile(configPath, updated, "utf8")
  }

  return {
    agent: "hermes",
    configPath,
    transport: "http",
    registeredAt: new Date().toISOString(),
  }
}

/**
 * OpenCode: write/merge a `"remote"` MCP entry in `~/.config/opencode/
 * opencode.json`. OpenCode 2.x reads `mcp.servers.<name>` (what
 * `opencode mcp add` writes); older 1.x read the top-level `mcp.<name>`, so
 * both are kept in sync for a clean migration. OpenCode merges every config
 * source it loads (global `.json` + `.jsonc`, project, env-injected — see
 * opencode.ai/docs/config/) rather than picking one exclusively, so writing
 * the plain `.json` twin alongside a hand-maintained `opencode.jsonc` is
 * safe: the two are additive, never a replace. Preserves every sibling key
 * (provider config, other `mcp` entries, other `mcp.servers` entries, …) — a
 * full read-modify-write, not a truncate. Reads the file back after writing
 * and verifies OpenCode 2.x's entry is really there.
 */
async function registerOpencode(
  detection: AgentDetection,
  mcpUrl: string,
): Promise<InstallStateEntry> {
  const configPath = detection.configPath
  let config: Record<string, unknown> = {}
  try {
    const raw = await fs.readFile(configPath, "utf8")
    config = JSON.parse(raw) as Record<string, unknown>
  } catch {
    // File doesn't exist yet (a sibling opencode.jsonc, if any, is left
    // untouched — OpenCode merges both) — start fresh.
  }
  if (!config.mcp || typeof config.mcp !== "object" || Array.isArray(config.mcp)) {
    config.mcp = {}
  }
  const mcp = config.mcp as Record<string, unknown>
  const servers =
    mcp.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers)
      ? (mcp.servers as Record<string, unknown>)
      : {}
  const entry = { type: "remote", url: mcpUrl }
  servers[SERVER_NAME] = entry
  mcp.servers = servers
  mcp[SERVER_NAME] = entry

  await fs.mkdir(dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf8")

  // Verify what is actually on disk: OpenCode 2.x only reads mcp.servers.
  let written = ""
  try {
    written = await fs.readFile(configPath, "utf8")
  } catch (err) {
    throw new Error(
      `wrote ${configPath}, but could not read it back to verify: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const inspected = inspectMcpRegistration("opencode", written)
  if (!inspected.present || inspected.url !== mcpUrl) {
    throw new Error(
      `wrote ${configPath}, but mcp.servers.${SERVER_NAME} with url ${mcpUrl} is not there on read-back`,
    )
  }

  return {
    agent: "opencode",
    configPath,
    transport: "http",
    registeredAt: new Date().toISOString(),
  }
}

// ── unregister ───────────────────────────────────────────────────────────────

async function unregisterAgent(entry: InstallStateEntry): Promise<void> {
  const serverKey = serverKeyFor(entry.appId, entry.importAlias)
  switch (entry.agent) {
    case "claude": {
      // Try `claude mcp remove` first, then fall back to file editing
      const result = await runCommand("claude", [
        "mcp", "remove", SERVER_NAME, "--scope", "user",
      ])
      if (result.code !== 0) {
        // Fall back to removing from .mcp.json
        if (entry.configPath.endsWith(".mcp.json")) {
          await removeFromJsonConfig(entry.configPath, serverKey)
        }
      }
      break
    }
    case "claude-desktop":
      await removeFromJsonConfig(entry.configPath, serverKey)
      // Mirror of the Claude-3p write in registerAgent (full-daemon entry only).
      if (!entry.appId && !entry.importAlias && platform() === "darwin") {
        const thirdParty = desktopThirdPartyConfigPath()
        if (await fileExists(thirdParty)) {
          try {
            await removeFromJsonConfig(thirdParty, serverKey)
          } catch {
            // best effort, like the write
          }
        }
      }
      break
    case "cursor":
    case "windsurf":
      await removeFromJsonConfig(entry.configPath, serverKey)
      break
    case "codex": {
      let content = ""
      try {
        content = await fs.readFile(entry.configPath, "utf8")
      } catch {
        return // file gone, nothing to remove
      }
      content = removeTomlTable(content, `mcp_servers.${serverKey}`)
      await fs.writeFile(entry.configPath, content.trimEnd() + "\n", "utf8")
      break
    }
    case "aider": {
      let content = ""
      try {
        content = await fs.readFile(entry.configPath, "utf8")
      } catch {
        return
      }
      content = removeYamlKey(content, "mcp_servers")
      await fs.writeFile(entry.configPath, content.trimEnd() + "\n", "utf8")
      break
    }
    case "hermes": {
      let content = ""
      try {
        content = await fs.readFile(entry.configPath, "utf8")
      } catch {
        return // file gone, nothing to remove
      }
      // Remove ONLY the agentproto sub-block; leave sibling servers intact.
      content = removeHermesMcpServer(content, SERVER_NAME)
      await fs.writeFile(entry.configPath, content, "utf8")
      break
    }
    case "opencode":
      await removeFromOpencodeConfig(entry.configPath, serverKey)
      break
  }
}

async function removeFromOpencodeConfig(configPath: string, serverKey: string = SERVER_NAME): Promise<void> {
  let config: Record<string, unknown> = {}
  try {
    const raw = await fs.readFile(configPath, "utf8")
    config = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return // file gone
  }
  if (config.mcp && typeof config.mcp === "object") {
    const mcp = config.mcp as Record<string, unknown>
    // OpenCode 2.x entry (mcp.servers.<key>) and the legacy 1.x alias.
    if (mcp.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers)) {
      const servers = mcp.servers as Record<string, unknown>
      delete servers[serverKey]
      if (Object.keys(servers).length === 0) delete mcp.servers
    }
    delete mcp[serverKey]
    await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf8")
  }
}

async function removeFromJsonConfig(configPath: string, serverKey: string = SERVER_NAME): Promise<void> {
  let config: Record<string, unknown> = {}
  try {
    const raw = await fs.readFile(configPath, "utf8")
    config = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return // file gone
  }
  if (config.mcpServers && typeof config.mcpServers === "object") {
    const servers = config.mcpServers as Record<string, unknown>
    delete servers[serverKey]
    await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf8")
  }
}

// ── daemon management ────────────────────────────────────────────────────────

export async function ensureDaemon(yes: boolean): Promise<number | null> {
  // Probe discovery first — maybe it's already running
  const report = await discoverDaemon()
  if (report.found) {
    // Verify it's actually reachable via /health
    try {
      await httpGetJson(`${report.found.url}/health`)
      const port = extractPort(report.found.url)
      process.stdout.write(`Daemon is running at ${report.found.url}\n`)
      return port
    } catch {
      // Fall through to start
    }
  }

  // Try to start the daemon via `agentproto daemon start` (launchd) or
  // `agentproto serve` (foreground fallback). We reuse the daemon command
  // for managed start, and serve for unmanaged.
  process.stdout.write("Starting daemon…\n")

  // First try `agentproto daemon start` (launchd kickstart)
  const startResult = await runCommand("agentproto", ["daemon", "start"])
  if (startResult.code === 0) {
    // Wait for it to come up — poll health for a few seconds
    const cfg = await loadConfig()
    let port: number
    try {
      port = resolveDaemonPort({
        env: process.env,
        ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}),
      }).port
    } catch {
      // An invalid AGENTPROTO_DAEMON_PORT: fall back to the config / default port like the other readers.
      port = cfg.daemon?.port ?? DEFAULT_PORT
    }
    if (await waitForHealth(port, 5000)) {
      process.stdout.write(`Daemon started at http://127.0.0.1:${port}\n`)
      return port
    }
  }

  // Fallback: `agentproto serve` in background (only if --yes to avoid surprise)
  if (yes) {
    const cfg = await loadConfig()
    let port: number
    try {
      port = resolveDaemonPort({
        env: process.env,
        ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}),
      }).port
    } catch {
      // An invalid AGENTPROTO_DAEMON_PORT: fall back to the config / default port like the other readers.
      port = cfg.daemon?.port ?? DEFAULT_PORT
    }
    const serveArgs = ["serve"]
    if (cfg.daemon?.workspace) serveArgs.push("--workspace", cfg.daemon.workspace)
    if (typeof cfg.daemon?.port === "number" || (process.env.AGENTPROTO_DAEMON_PORT ?? "").trim() !== "") {
      serveArgs.push("--port", String(port))
    }

    // Spawn in background
    const child = spawn("agentproto", serveArgs, {
      stdio: "ignore",
      detached: true,
    })
    // A detached fire-and-forget spawn still throws an unhandled
    // exception on a bare 'error' event (e.g. "agentproto" not on PATH) —
    // the `waitForHealth` timeout below already reports the failure
    // (returns null), so this only needs to keep the event from going
    // unhandled.
    child.once("error", () => {})
    child.unref()

    if (await waitForHealth(port, 10_000)) {
      process.stdout.write(`Daemon started at http://127.0.0.1:${port}\n`)
      return port
    }
  }

  return null
}

async function waitForHealth(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await httpGetJson(`http://127.0.0.1:${port}/health`)
      return true
    } catch {
      await sleep(500)
    }
  }
  return false
}

// ── install-state ────────────────────────────────────────────────────────────

export async function loadInstallState(): Promise<InstallState> {
  try {
    const raw = await fs.readFile(STATE_FILE, "utf8")
    const parsed = JSON.parse(raw) as InstallState
    if (Array.isArray(parsed.entries)) return parsed
  } catch {
    // File doesn't exist or is malformed
  }
  return { entries: [] }
}

async function saveInstallState(state: InstallState): Promise<void> {
  await fs.mkdir(dirname(STATE_FILE), { recursive: true })
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8")
}

// ── helpers ──────────────────────────────────────────────────────────────────

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.access(path)
    return true
  } catch {
    return false
  }
}

async function dirExists(path: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path)
    return stat.isDirectory()
  } catch {
    return false
  }
}

async function isBinaryOnPath(name: string): Promise<boolean> {
  const result = await runCommand(
    process.platform === "win32" ? "where" : "which",
    [name],
  )
  return result.code === 0 && result.stdout.trim().length > 0
}

interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

function runCommand(cmd: string, args: string[]): Promise<CommandResult> {
  return new Promise(resolve => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    })
    let stdout = ""
    let stderr = ""
    child.stdout?.setEncoding("utf8").on("data", c => (stdout += c))
    child.stderr?.setEncoding("utf8").on("data", c => (stderr += c))
    child.on("error", err =>
      resolve({ code: 127, stdout, stderr: err.message }),
    )
    child.on("exit", code => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

function extractPort(url: string): number {
  const match = url.match(/:(\d+)$/)
  return match ? parseInt(match[1]!, 10) : DEFAULT_PORT
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Remove a `[section.name]` table block from TOML content. */
function removeTomlTable(content: string, fullName: string): string {
  // Match [mcp_servers.agentproto] and everything until the next table header or EOF
  const header = `[${fullName}]`
  const lines = content.split("\n")
  const result: string[] = []
  let skipping = false
  for (const line of lines) {
    if (line.trim() === header) {
      skipping = true
      continue
    }
    if (skipping) {
      // Stop skipping when we hit another table header or EOF
      if (/^\s*\[/.test(line) && line.trim() !== header) {
        skipping = false
        result.push(line)
      }
      // else: skip the line (part of the block)
    } else {
      result.push(line)
    }
  }
  return result.join("\n")
}

/** Remove a top-level YAML key and its nested block. */
/**
 * Surgically add or update an HTTP MCP server `name` (→ `url`, `enabled: true`)
 * under the top-level `mcp_servers:` map of a hermes config.yaml, preserving
 * every sibling entry and the rest of the file (comments, structure). If
 * `mcp_servers:` is absent, a fresh block is appended at EOF; `mcp_servers: {}`
 * is converted to block form. Pure — returns content unchanged when already
 * identical.
 */
export function upsertHermesMcpServer(
  content: string,
  name: string,
  url: string,
): string {
  const lines = content.split("\n")
  const childBlock = (indent: string): string[] => [
    `${indent}${name}:`,
    `${indent}  url: ${url}`,
    `${indent}  enabled: true`,
  ]

  const headerIdx = lines.findIndex((l) => /^mcp_servers:[ \t]*$/.test(l))

  if (headerIdx === -1) {
    // `mcp_servers: {}` inline-empty → convert to block form with our entry.
    const emptyIdx = lines.findIndex((l) =>
      /^mcp_servers:[ \t]*\{[ \t]*\}[ \t]*$/.test(l),
    )
    if (emptyIdx !== -1) {
      const out = [...lines]
      out.splice(emptyIdx, 1, "mcp_servers:", ...childBlock("  "))
      return out.join("\n")
    }
    // No mcp_servers key → append a fresh block.
    const base = content.replace(/[ \t\n]*$/, "")
    return `${base}\nmcp_servers:\n${childBlock("  ").join("\n")}\n`
  }

  // Block form: find child indent (first child) + the block's end (first
  // top-level line after the header, or EOF).
  let childIndent = "  "
  let sawChild = false
  let blockEnd = lines.length
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) { blockEnd = i; break }
    if (line.trim() === "") continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) { blockEnd = i; break }
    if (!sawChild) { childIndent = " ".repeat(indent); sawChild = true }
    blockEnd = i + 1
  }

  const childHeader = `${childIndent}${name}:`
  for (let i = headerIdx + 1; i < blockEnd; i++) {
    const line = lines[i]
    if (line === undefined) continue
    if (line.replace(/[ \t]+$/, "") !== childHeader) continue
    // Existing entry → replace its sub-block (this line + deeper descendants,
    // stopping at a blank line or a dedent).
    let end = i + 1
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]
      if (l === undefined || l.trim() === "") { end = j; break }
      const ind = l.length - l.trimStart().length
      if (ind <= childIndent.length) { end = j; break }
      end = j + 1
    }
    const out = [...lines]
    out.splice(i, end - i, ...childBlock(childIndent))
    return out.join("\n")
  }

  // Not present → insert as the first child right after the header.
  const out = [...lines]
  out.splice(headerIdx + 1, 0, ...childBlock(childIndent))
  return out.join("\n")
}

/**
 * Remove ONLY the `name:` sub-block under the top-level `mcp_servers:` map of a
 * hermes config.yaml, leaving sibling servers and the rest of the file intact.
 * Pure — returns content unchanged when `mcp_servers`/`name` is absent.
 */
export function removeHermesMcpServer(content: string, name: string): string {
  const lines = content.split("\n")
  const headerIdx = lines.findIndex((l) => /^mcp_servers:[ \t]*$/.test(l))
  if (headerIdx === -1) return content

  // child indent from the first child; bail if the block is empty.
  let childIndent = ""
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) return content
    if (line.trim() === "") continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) return content
    childIndent = " ".repeat(indent)
    break
  }
  if (childIndent === "") return content

  const childHeader = `${childIndent}${name}:`
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (i > headerIdx && line.replace(/[ \t]+$/, "") === childHeader) {
      // Skip this line + its deeper descendants (stop at blank or dedent).
      i++
      while (i < lines.length) {
        const l = lines[i]!
        if (l.trim() === "") break
        const ind = l.length - l.trimStart().length
        if (ind <= childIndent.length) break
        i++
      }
      continue
    }
    out.push(line)
    i++
  }
  return out.join("\n")
}

function removeYamlKey(content: string, key: string): string {
  const lines = content.split("\n")
  const result: string[] = []
  let skipping = false
  let skipIndent = -1
  for (const line of lines) {
    if (!skipping) {
      // Match top-level key (no leading whitespace, followed by colon)
      const match = new RegExp(`^${key}:\\s*$`).exec(line)
      if (match) {
        skipping = true
        skipIndent = 0
        continue
      }
      result.push(line)
    } else {
      const indent = line.search(/\S/)
      if (indent === -1 || indent <= skipIndent) {
        // Blank line or dedented — stop skipping
        skipping = false
        skipIndent = -1
        result.push(line)
      }
      // else: skip (part of the block)
    }
  }
  return result.join("\n")
}


