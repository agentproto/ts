import { promises as fs } from "node:fs"

import { hasDuplicateKey } from "../access/json-keys.js"
import { INVALID_LINK_POLICY_WRITE, linkPolicyOfFile } from "../links/settings.js"
import type { AgentprotoConfig } from "./config.js"
import { CONFIG_FILE_PATH } from "./save-config.js"

/** `config.json` exists but cannot be read as a JSON object: a writer must stop, not start again from `{}`. */
export class ConfigUnreadableError extends Error {
  constructor(target: string, why: string, advice = "Fix or move the file, then try again.") {
    super(`${target} exists but ${why}; nothing was written. ${advice}`)
    this.name = "ConfigUnreadableError"
  }
}

/**
 * The configuration for a read-modify-write, read STRICTLY. An absent file is `{}`; a file that exists and cannot be read, is not JSON or is not
 * a JSON object throws `ConfigUnreadableError`. `loadConfig` is tolerant on purpose (a reader boots with defaults), and a writer that started from
 * its `{}` would erase everything else in the file. Every command or tool that loads, changes and saves the file uses this one.
 * A file with an `access` section and a key written twice, at any depth, throws too: `JSON.parse` keeps the last one, and saving would make that
 * the file.
 */
export async function loadConfigStrict(path?: string, opts?: { rejectDuplicateKeys?: boolean; forWrite?: boolean }): Promise<AgentprotoConfig> {
  return (await loadConfigStrictWithRaw(path, opts)).config
}

function deviceSpawnFlag(features: unknown): boolean | undefined {
  if (features === undefined) return undefined
  if (features === null || typeof features !== "object" || Array.isArray(features)) return false
  if (!Object.hasOwn(features, "deviceSpawnAllow")) return undefined
  return (features as { deviceSpawnAllow?: unknown }).deviceSpawnAllow === true
}

export async function readDeviceSpawnAllow(profileName?: string, configPath?: string): Promise<boolean> {
  try {
    const config = await loadConfigStrict(configPath, { rejectDuplicateKeys: true })
    const global = deviceSpawnFlag(config.features)
    const profile = profileName ? config.profiles?.[profileName] : undefined
    if (profile !== undefined && (profile === null || typeof profile !== "object" || Array.isArray(profile))) return false
    const selected = deviceSpawnFlag(profile?.features)
    return global !== false && selected !== false && (global === true || selected === true)
  } catch {
    return false
  }
}

/**
 * The same strict read, with the exact text it came from (`null` for an absent file): a writer that commits only over those bytes compares with it.
 * `allowDuplicateKeys` is for a reader that writes nothing and judges the duplicate itself.
 */
export async function loadConfigStrictWithRaw(
  path?: string,
  opts: { allowDuplicateKeys?: boolean; rejectDuplicateKeys?: boolean; forWrite?: boolean } = {},
): Promise<{ config: AgentprotoConfig; raw: string | null }> {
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
    if (!opts.forWrite || linkPolicyOfFile({ raw }).state !== "invalid") {
      throw new ConfigUnreadableError(target, "is not valid JSON")
    }
  }
  if (opts.forWrite && linkPolicyOfFile({ config: parsed, raw }).state === "invalid") {
    throw new ConfigUnreadableError(target, "has an invalid app link policy", INVALID_LINK_POLICY_WRITE)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new ConfigUnreadableError(target, "is not a JSON object")
  if ((opts.rejectDuplicateKeys || (!opts.allowDuplicateKeys && "access" in parsed)) && hasDuplicateKey(raw, parsed)) {
    throw new ConfigUnreadableError(target, opts.rejectDuplicateKeys ? "names a key twice" : "names a key twice while it has an access section")
  }
  return { config: parsed as AgentprotoConfig, raw }
}
