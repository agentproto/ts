import { readFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { agentprotoHome, ensureDefaultAgentprotoHome } from "../agentproto-home.js"
import { writeFileDurable } from "../durable-file.js"
import { INVALID_LINK_POLICY_WRITE, linkPolicyOfText } from "../links/settings.js"
import type { AgentprotoConfig } from "./config.js"

export const CONFIG_VERSION = 1 as const

export const CONFIG_FILE_PATH = (): string => join(agentprotoHome(), "config.json")

export class InvalidLinkPolicyWriteError extends Error {
  constructor() {
    super(INVALID_LINK_POLICY_WRITE)
    this.name = "InvalidLinkPolicyWriteError"
  }
}

/**
 * Write config.json atomically (tmp + rename) so a concurrent
 * `agentproto config edit` can't half-truncate the file. Writes
 * `next` AS-IS — callers are expected to pass the full desired
 * state (loaded the existing config, mutated, passed it back). The writer
 * stamps CONFIG_VERSION unless preserveVersion is set.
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
  opts: { commitIf?: () => boolean; preserveVersion?: boolean } = {},
): Promise<void> {
  if (path === undefined) ensureDefaultAgentprotoHome()
  const target = path ?? CONFIG_FILE_PATH()
  const payload = opts.preserveVersion ? next : { ...next, version: CONFIG_VERSION }
  await writeFileDurable(target, JSON.stringify(payload, null, 2) + "\n", {
    mode: await configFileMode(target),
    // Checked right before the rename: `false` abandons the write and leaves the file as it is (the caller reads it back to know).
    commitIf: () => {
      let raw: string
      try {
        raw = readFileSync(target, "utf8")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        return opts.commitIf?.() ?? true
      }
      if (linkPolicyOfText(raw).state === "invalid") throw new InvalidLinkPolicyWriteError()
      return opts.commitIf?.() ?? true
    },
  })
}

/**
 * config.json can hold credentials, so it is written 0600. An existing file
 * that is already stricter (no bit outside 0600, e.g. 0400) keeps its mode;
 * a wider one is tightened to 0600.
 */
async function configFileMode(target: string): Promise<number> {
  if (process.platform === "win32") return 0o600
  try {
    const existing = (await stat(target)).mode & 0o777
    return (existing & ~0o600) === 0 && existing !== 0 ? existing : 0o600
  } catch {
    return 0o600
  }
}
