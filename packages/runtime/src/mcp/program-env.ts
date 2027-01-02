/** Which environment a stdio MCP program gets, carried on the connection config an import resolves to. */

import type { McpConnectionConfig } from "./client-pool.js"

/** `declared`: a basic set plus what the entry declares. `inherited`: the daemon's whole environment. */
export type ProgramEnv = "declared" | "inherited"

// `Symbol.for`: the same mark in every bundle that holds this module.
const MARK = Symbol.for("agentproto.mcp.programEnv")
type Marked = McpConnectionConfig & { [MARK]?: ProgramEnv }

/** Not enumerable: the config's hashes do not change. */
export function markProgramEnv(config: McpConnectionConfig, mode: ProgramEnv): void {
  Object.defineProperty(config, MARK, { value: mode, configurable: true })
}

export const programEnvOf = (config: McpConnectionConfig): ProgramEnv | undefined => (config as Marked)[MARK]
