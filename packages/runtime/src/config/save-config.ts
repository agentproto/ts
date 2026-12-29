import { join } from "node:path"
import { agentprotoHome, ensureDefaultAgentprotoHome } from "../agentproto-home.js"
import { writeFileDurable } from "../durable-file.js"
import type { AgentprotoConfig } from "./config.js"

export const CONFIG_VERSION = 1 as const

export const CONFIG_FILE_PATH = (): string => join(agentprotoHome(), "config.json")

/**
 * Write config.json atomically (tmp + rename) so a concurrent
 * `agentproto config edit` can't half-truncate the file. Writes
 * `next` AS-IS — callers are expected to pass the full desired
 * state (loaded the existing config, mutated, passed it back).
 *
 * Earlier versions deep-merged with the on-disk file, but that made
 * deletions impossible: `setConfigKey(cfg, "x", undefined)` would
 * remove the key from memory, then the deep-merge would silently
 * re-add it from disk. The current design trusts the caller's
 * snapshot and uses atomic rename for crash safety.
 */
export async function saveConfig(
  next: AgentprotoConfig,
  path?: string,
): Promise<void> {
  if (path === undefined) ensureDefaultAgentprotoHome()
  const target = path ?? CONFIG_FILE_PATH()
  const payload = { ...next, version: CONFIG_VERSION }
  await writeFileDurable(target, JSON.stringify(payload, null, 2) + "\n")
}
