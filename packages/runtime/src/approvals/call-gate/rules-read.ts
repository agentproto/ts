/**
 * The rules as the gate reads them, with nothing else: the configuration read strictly, the seal, and whether the seal is gone while the journal
 * keeps its trace. Pure reading (it writes nothing, it finishes no half-done rules write), shared by the daemon's gate and by the read-only preview.
 */

import { readFile } from "node:fs/promises"

import type { LoadedRules } from "./gate.js"
import { journalHasRuleChange } from "./journal.js"
import { readRulesSeal, type SealRead } from "../rules/seal.js"
import { loadRulesInput } from "../rules/source.js"

/** The file read strictly: absent is no configuration, an unreadable or malformed one is not "no rules". */
export async function readConfigStrict(path: string): Promise<object | "unreadable"> {
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? {} : "unreadable"
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : "unreadable"
  } catch {
    return "unreadable"
  }
}

/** The rules as the gate reads them, and the seal as read in that same reading (one read: what is shown and what is decided cannot differ). */
export interface RulesSnapshot {
  loaded: LoadedRules | "unreadable"
  seal: SealRead
}

export async function readRulesSnapshot(configPath: string, stateDir: string): Promise<RulesSnapshot> {
  return snapshotOf(await readConfigStrict(configPath), stateDir)
}

/** The same reading, from a configuration already read (a caller that needs the file itself beside the rules reads it once). */
export function snapshotOf(config: object | "unreadable", stateDir: string): RulesSnapshot {
  const seal = readRulesSeal(stateDir)
  if (config === "unreadable") return { loaded: "unreadable", seal }
  const input = loadRulesInput(config, stateDir, seal)
  // A seal that cannot be read proves there was one: it is treated as a vanished seal even with no trace in the journal.
  return { loaded: { input, sealMissing: seal.kind === "corrupt" || (seal.kind === "absent" && journalHasRuleChange(stateDir)) }, seal }
}

/** What the gate loads for one call: the rules and `sealMissing`, or `"unreadable"` when the configuration cannot be read (the owner is asked). */
export async function readRulesNow(configPath: string, stateDir: string): Promise<LoadedRules | "unreadable"> {
  return (await readRulesSnapshot(configPath, stateDir)).loaded
}
