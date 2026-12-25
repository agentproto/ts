/**
 * `start({ nativeTools: "none" })`: run a harness without any of its own
 * built-in tools (shell, file access, web, sub-agents). The session can only
 * call the MCP servers it was started with.
 *
 * Each harness has its own way to do it, named by the manifest's
 * `capabilities.nativeToolsOff.via` and applied here. Not every one is a
 * documented setting of the harness, so the manifest also names the exact
 * versions it was proven on (`provenOn`), and this module refuses to start
 * anything else: another pinned version, a dependency that resolved to another
 * version, or a binary the operator substituted. A harness that cannot do it
 * refuses too. The setting is never dropped with a warning.
 */
import { readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { CODEX_CONFIG_ENV } from "./codex-shell-path.js"
import type { AgentCliDefinition, AgentCliStateHome } from "./types.js"

type Table = Record<string, unknown>

export const NATIVE_TOOLS_UNENFORCEABLE = "native_tools_unenforceable"

/** The harness was not started: its built-in tools could not be turned off for sure. */
export class NativeToolsUnenforceableError extends Error {
  readonly code = NATIVE_TOOLS_UNENFORCEABLE
  constructor(message: string) {
    super(message)
    this.name = "NativeToolsUnenforceableError"
  }
}

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v)

function splitSpec(spec: string | undefined): { name: string; version: string } | undefined {
  const at = spec?.lastIndexOf("@") ?? -1
  return spec && at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1) } : undefined
}

/**
 * Why this manifest cannot run without built-in tools, or undefined when it
 * can. Reads the manifest only: what is installed is checked at the start.
 */
export function nativeToolsOffProblem(definition: Pick<AgentCliDefinition, "id" | "name" | "bin" | "bin_args" | "capabilities">, platform: NodeJS.Platform = process.platform): string | undefined {
  const label = definition.name ?? definition.id
  const support = definition.capabilities?.nativeToolsOff
  if (!support) return `${label} cannot run without its built-in tools.`
  const pin = definition.bin === "npx" && definition.bin_args?.[0] === "-y" ? splitSpec(definition.bin_args[1]) : undefined
  if (!pin || support.provenOn[pin.name] !== pin.version) {
    return `${label} cannot run without its built-in tools in this version.`
  }
  // The version of a dependency is read where npm installed the package, which is not looked up on Windows.
  if (platform === "win32" && Object.keys(support.provenOn).length > 1) {
    return `${label} cannot run without its built-in tools on Windows for now.`
  }
  return undefined
}

/** The version of `name` that code in `from` loads: Node's own lookup, up the `node_modules` directories. */
function installedVersion(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    try {
      const { version } = JSON.parse(readFileSync(join(dir, "node_modules", name, "package.json"), "utf8")) as Table
      return typeof version === "string" ? version : undefined
    } catch {
      if (dirname(dir) === dir) return undefined
    }
  }
}

/**
 * Refuse a start whose harness is not exactly what the setting was proven on.
 * `installedBin` is the pinned package's own command when it is installed
 * (`resolveNpxFastPath`). Without it npm downloads the package at the start,
 * so what its dependencies resolve to is not known yet.
 */
export function assertNativeToolsOff(
  definition: AgentCliDefinition,
  opts: { env: Readonly<Record<string, string | undefined>>; installedBin?: string },
): void {
  const problem = nativeToolsOffProblem(definition)
  if (problem) throw new NativeToolsUnenforceableError(`${problem} Run this agent with another coding agent.`)
  const label = definition.name ?? definition.id
  const { provenOn, binaryEnv } = definition.capabilities!.nativeToolsOff!
  const override = binaryEnv?.find(name => opts.env[name]?.trim())
  if (override) {
    throw new NativeToolsUnenforceableError(
      `This agent runs without built-in tools, which only works with the ${label} version agentproto installs, and ${override} points to another program. ` +
        `Unset ${override} and restart agentproto, or run this agent with another coding agent.`,
    )
  }
  const pinned = splitSpec(definition.bin_args![1])!.name
  for (const [name, version] of Object.entries(provenOn)) {
    if (name === pinned) continue
    let found: string | undefined
    try {
      found = opts.installedBin ? installedVersion(dirname(realpathSync(opts.installedBin)), name) : undefined
    } catch {
      // The command vanished since it was found: same as not installed.
    }
    if (found === version) continue
    throw new NativeToolsUnenforceableError(
      found === undefined
        ? `This agent runs without built-in tools, and ${label} has to be installed before it can start that way. ` +
            `Run \`agentproto install ${definition.id}\`, or run this agent with another coding agent.`
        : `This agent runs without built-in tools, and the installed ${label} (${name} ${found}) is not a version where that is known to work (${version}). ` +
            `Update agentproto, then run \`agentproto install ${definition.id} --force\`, or run this agent with another coding agent.`,
    )
  }
}

/** A failed start of a session without built-in tools, with what the user can do about it. The original error comes first. */
export function withNativeToolsOffHint(err: Error, definition: AgentCliDefinition): Error {
  const label = definition.name ?? definition.id
  return new Error(
    `${err.message}\n` +
      `This agent was started without ${label}'s built-in tools, as its app asks. ` +
      `If ${label} starts normally in your other sessions, run \`agentproto install ${definition.id} --force\` and try again, ` +
      "or run this agent with another coding agent.",
    { cause: err },
  )
}

/** Claude Code: `_meta.claudeCode.options` of `session/new` and `session/load`. No built-in tool, and no MCP server beyond the session's own. */
export function claudeWithoutNativeTools(meta: Table | undefined): Table {
  const claudeCode = isTable(meta?.claudeCode) ? meta.claudeCode : {}
  const options = isTable(claudeCode.options) ? claudeCode.options : {}
  return { ...meta, claudeCode: { ...claudeCode, options: { ...options, tools: [], strictMcpConfig: true } } }
}

const CODEX_FEATURES_OFF = [
  "multi_agent",
  "multi_agent_v2",
  "apps",
  "plugins",
  "browser_use",
  "computer_use",
  "image_generation",
  "goals",
  "tool_suggest",
] as const

/** Config tables that add tools: what the operator set there does not reach this session. */
const CODEX_TOOL_TABLES = ["agents", "features", "mcp_servers", "projects", "tools", "web_search"]

/**
 * Codex: no execution environment, so no command runs and no file is read or
 * written, and the tools that need none are switched off one by one. `cwd` is
 * the real path. Its own project config is not loaded, it could add servers.
 */
export function codexWithoutNativeTools(env: Record<string, string>, cwd: string): void {
  let prior: unknown = {}
  try {
    prior = env[CODEX_CONFIG_ENV] ? JSON.parse(env[CODEX_CONFIG_ENV]) : {}
  } catch {
    prior = undefined
  }
  if (!isTable(prior)) {
    throw new NativeToolsUnenforceableError(
      `This agent runs without built-in tools, and ${CODEX_CONFIG_ENV} holds a value Codex cannot read. Fix or unset ${CODEX_CONFIG_ENV}, then try again.`,
    )
  }
  const features = isTable(prior.features) ? prior.features : {}
  const kept = Object.entries(prior).filter(([key]) => !CODEX_TOOL_TABLES.includes(key.split(".")[0]!))
  env[CODEX_CONFIG_ENV] = JSON.stringify({
    ...Object.fromEntries(kept),
    web_search: "disabled",
    agents: { enabled: false },
    features: { ...features, ...Object.fromEntries(CODEX_FEATURES_OFF.map(name => [name, false])) },
    projects: { [cwd]: { trust_level: "untrusted" } },
  })
  env.CODEX_EXEC_SERVER_URL = "none"
}

/**
 * Codex: the session gets its own home, as an OS-confined one does, so the
 * operator's config adds no server, and the same settings go in its config
 * file: the side threads Codex starts by itself read only that.
 */
export function codexHomeWithoutNativeTools(home: AgentCliStateHome): AgentCliStateHome {
  const toml = [
    'web_search = "disabled"',
    "",
    "[agents]",
    "enabled = false",
    "",
    "[features]",
    ...CODEX_FEATURES_OFF.map(name => `${name} = false`),
    "",
  ].join("\n")
  return { ...home, isolate: "always", seed: { ...home.seed, "config.toml": `${home.seed?.["config.toml"] ?? ""}${toml}` } }
}

const OPENCODE_AGENTS = ["build", "plan", "general", "explore"]
const OPENCODE_CONFIG_ENV = "OPENCODE_CONFIG_CONTENT"

/** The name OpenCode gives a server's tools is `<server>_<tool>`, with every other character replaced. */
const opencodeToolPrefix = (server: string): string => `${server.replace(/[^a-zA-Z0-9_-]/g, "_")}_`

/**
 * OpenCode: everything is denied except the tools of the session's own MCP
 * servers, for the general rules and for each agent's own (an agent's rules
 * come after the general ones). The project's OpenCode config is not read, and
 * the inline config loses its own servers; one from the user's global config
 * may still start, with every tool denied. A stricter rule already set for one
 * of the session's servers' tools stays.
 */
export function opencodeWithoutNativeTools(env: Record<string, string>, servers: readonly string[]): void {
  let prior: unknown = {}
  try {
    prior = env[OPENCODE_CONFIG_ENV] ? JSON.parse(env[OPENCODE_CONFIG_ENV]) : {}
  } catch {
    prior = undefined
  }
  if (!isTable(prior)) {
    throw new NativeToolsUnenforceableError(
      `This agent runs without built-in tools, and ${OPENCODE_CONFIG_ENV} holds a value OpenCode cannot read. Fix or unset ${OPENCODE_CONFIG_ENV}, then try again.`,
    )
  }
  const { mcp: _servers, ...kept } = prior
  const prefixes = servers.map(opencodeToolPrefix)
  const block = (existing: unknown): Table => ({
    "*": "deny",
    ...Object.fromEntries(prefixes.map(prefix => [`${prefix}*`, "allow"])),
    ...Object.fromEntries(
      Object.entries(isTable(existing) ? existing : {}).filter(
        ([key, action]) => (action === "ask" || action === "deny") && prefixes.some(prefix => key.startsWith(prefix)),
      ),
    ),
  })
  const agents = isTable(prior.agent) ? prior.agent : {}
  const general = block(prior.permission)
  env[OPENCODE_CONFIG_ENV] = JSON.stringify({
    ...kept,
    permission: general,
    default_agent: "build",
    agent: {
      ...agents,
      ...Object.fromEntries(
        [...new Set([...OPENCODE_AGENTS, ...Object.keys(agents)])].map(name => {
          const agent = isTable(agents[name]) ? agents[name] : {}
          return [name, { ...agent, permission: { ...general, ...block(agent.permission) } }]
        }),
      ),
    },
  })
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1"
}

/** The OpenCode agents whose rules this session wrote. Another one could bring its own. */
export const isOpencodeAgentWithoutNativeTools = (modeId: string): boolean => modeId === "build" || modeId === "plan"
