/**
 * What the watcher remembers across a daemon restart, in one small private file:
 *  - when a (agent, service, program) was last raised (one notice a day);
 *  - how many times the owner refused it: refused twice = quiet for 30 days.
 * Keys are hashed, so the file holds no name and no path. Bounded; a damaged
 * or unreadable file is an empty memory, never an error.
 */

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { agentprotoHome } from "../../agentproto-home.js"
import { writeFileDurableSync } from "../../durable-file.js"

export const REFUSALS_TO_MUTE = 2
export const MUTE_MS = 30 * 24 * 3600_000
const MAX_ENTRIES = 500

interface Entry {
  /** Last time it was raised (epoch ms). */
  raised?: number
  /** Owner refusals (epoch ms of each, newest last). */
  refused?: number[]
}

export interface DenialMemory {
  /** The stable, anonymous key of a (who, service, program). */
  keyOf(who: string, service: string, program: string): string
  raisedWithin(key: string, ms: number): boolean
  markRaised(key: string): void
  /** The owner said no to this one. */
  recordRefusal(key: string): void
  /** Refused twice within the last 30 days. */
  isMuted(key: string): boolean
}

export function createDenialMemory(opts: { file?: string; now?: () => number } = {}): DenialMemory {
  const now = opts.now ?? Date.now
  const file = opts.file ?? join(agentprotoHome(), "os-denials.json")
  let entries: Record<string, Entry> = {}
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      // Each entry is rebuilt from what it should hold: a parseable file with any other shape loses only that entry.
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v !== "object" || v === null || Array.isArray(v)) continue
        const { raised, refused } = v as { raised?: unknown; refused?: unknown }
        const e: Entry = {}
        if (typeof raised === "number" && Number.isFinite(raised)) e.raised = raised
        if (Array.isArray(refused)) e.refused = refused.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).slice(-10)
        if (e.raised !== undefined || (e.refused?.length ?? 0) > 0) entries[k] = e
      }
    }
  } catch {
    // no file yet, or unreadable: start empty
  }
  const save = (): void => {
    const t = now()
    for (const [k, e] of Object.entries(entries)) {
      const refused = (e.refused ?? []).filter(x => t - x < MUTE_MS)
      if (refused.length > 0) e.refused = refused
      else delete e.refused
      if (e.raised !== undefined && t - e.raised > MUTE_MS) delete e.raised
      if (e.raised === undefined && e.refused === undefined) delete entries[k]
    }
    const keys = Object.keys(entries)
    if (keys.length > MAX_ENTRIES) {
      keys.sort((a, b) => Math.max(entries[a]!.raised ?? 0, ...(entries[a]!.refused ?? [])) - Math.max(entries[b]!.raised ?? 0, ...(entries[b]!.refused ?? [])))
      for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete entries[k]
    }
    try {
      writeFileDurableSync(file, JSON.stringify(entries), 0o600)
    } catch {
      // the memory is a convenience: a full disk must not break the daemon
    }
  }
  const entry = (key: string): Entry => (entries[key] ??= {})
  return {
    keyOf: (who, service, program) => createHash("sha256").update(`${who}\0${service}\0${program}`).digest("hex").slice(0, 24),
    raisedWithin: (key, ms) => {
      const r = entries[key]?.raised
      return r !== undefined && now() - r < ms
    },
    markRaised(key) {
      entry(key).raised = now()
      save()
    },
    recordRefusal(key) {
      const e = entry(key)
      e.refused = [...(e.refused ?? []), now()]
      save()
    },
    isMuted: key => (entries[key]?.refused ?? []).filter(x => now() - x < MUTE_MS).length >= REFUSALS_TO_MUTE,
  }
}

let shared: DenialMemory | undefined
/** The daemon's memory (its file is under the daemon's home). */
export const denialMemory = (): DenialMemory => (shared ??= createDenialMemory())
