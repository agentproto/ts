import { promises as fs } from "node:fs"

import type { AgentprotoConfig } from "./config.js"
import { CONFIG_FILE_PATH } from "./save-config.js"

/** `config.json` exists but cannot be read as a JSON object: a writer must stop, not start again from `{}`. */
export class ConfigUnreadableError extends Error {
  constructor(target: string, why: string) {
    super(`${target} exists but ${why}; nothing was written. Fix or move the file, then try again.`)
    this.name = "ConfigUnreadableError"
  }
}

/**
 * The configuration for a read-modify-write, read STRICTLY. An absent file is `{}`; a file that exists and cannot be read, is not JSON or is not
 * a JSON object throws `ConfigUnreadableError`. `loadConfig` is tolerant on purpose (a reader boots with defaults), and a writer that started from
 * its `{}` would erase everything else in the file. Every command or tool that loads, changes and saves the file uses this one.
 */
export async function loadConfigStrict(path?: string): Promise<AgentprotoConfig> {
  return (await loadConfigStrictWithRaw(path)).config
}

/** The same strict read, with the exact text it came from (`null` for an absent file): a writer that commits only over those bytes compares with it. */
export async function loadConfigStrictWithRaw(path?: string): Promise<{ config: AgentprotoConfig; raw: string | null }> {
  const target = path ?? CONFIG_FILE_PATH()
  let raw: string
  try {
    raw = await fs.readFile(target, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { config: {}, raw: null }
    throw new ConfigUnreadableError(target, "cannot be read")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ConfigUnreadableError(target, "is not valid JSON")
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new ConfigUnreadableError(target, "is not a JSON object")
  return { config: parsed as AgentprotoConfig, raw }
}
