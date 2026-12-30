/**
 * The one writer of the access registry. Every change is a function from the
 * registry as it is to the next one, applied under the lock of the registry path:
 * the writer raises `revision` by one, reads the result with the same strict
 * reader that will read it back, applies the guards, writes the journal line,
 * writes the file atomically and reads it back.
 *
 * A registry that is missing or invalid is never overwritten by an ordinary
 * write: only creation (missing) and repair (missing or invalid) may.
 *
 * Where both are taken, the registry lock comes first, then the configuration
 * lock.
 */

import { randomBytes } from "node:crypto"
import { chmodSync, linkSync, lstatSync, mkdirSync, renameSync } from "node:fs"
import { dirname, join } from "node:path"
import { withConfigLock } from "../config/config-lock.js"
import { writeFileDurable } from "../durable-file.js"
import { parseRegistry, type AccessRegistry } from "./format.js"
import { EMPTY_REGISTRY, refusal } from "./guards.js"
import { appendAccessJournal, readAccessJournal, type AccessJournalEntry } from "./journal.js"
import { MAX_REGISTRY_BYTES, accessRegistryCopyPath, accessRegistryPath, readAccessRegistry, readRegistryFile, type RegistryRead } from "./read.js"

export type AccessWriteCode =
  /** A guard or the strict reader refuses the result. */
  | "refused"
  /** The registry is missing or invalid (or, for creation and repair, is not). */
  | "state"
  /** The registry is no longer the one the change was prepared on. */
  | "changed"
  /** The journal cannot be written, so nothing is. */
  | "journal"
  /** Writing, or reading back, failed. */
  | "io"

/** Unless `code` is `io`, nothing was written. */
export class AccessWriteError extends Error {
  readonly code: AccessWriteCode
  constructor(code: AccessWriteCode, message: string) {
    super(message)
    this.name = "AccessWriteError"
    this.code = code
  }
}

export type RegistryChange = (current: AccessRegistry) => AccessRegistry

export interface AccessAct {
  /** A fixed word for the journal. */
  act: string
  /** The entry the act came through: a provider id. */
  via: string
  now?: Date
}

export interface AccessWritten {
  registry: AccessRegistry
  /** Ids of the persons and bindings that differ. */
  ids: readonly string[]
  /** Said when the registry was written but its copy for repair was not. */
  warning?: string
}

/** The ids of the records that differ between two registries. */
function touched(current: AccessRegistry, next: AccessRegistry): string[] {
  return (["persons", "bindings"] as const).flatMap(list => {
    const before = new Map(current[list].map(r => [r.id, JSON.stringify(r)]))
    const after = new Map(next[list].map(r => [r.id, JSON.stringify(r)]))
    return [...new Set([...before.keys(), ...after.keys()])].filter(id => before.get(id) !== after.get(id))
  })
}

/**
 * The registry that `change` makes of `current` at `revision`, read as strictly
 * as from disk and passed by every guard. Writes nothing: what a caller shows
 * before asking, and what the writer itself writes.
 */
export function planAccessChange(current: AccessRegistry, change: RegistryChange, revision = current.revision + 1, now: Date = new Date()): AccessRegistry {
  const changed = change(structuredClone(current) as AccessRegistry)
  const text = serialize({ ...changed, revision })
  const parsed = parseRegistry(JSON.parse(text))
  if (!("registry" in parsed)) throw new AccessWriteError("refused", `the result would not be a valid registry: ${parsed.reason}`)
  if (Buffer.byteLength(text) > MAX_REGISTRY_BYTES) throw new AccessWriteError("refused", "the registry would be too large")
  const why = refusal(current, parsed.registry, now)
  if (why !== undefined) throw new AccessWriteError("refused", why)
  return parsed.registry
}

const serialize = (registry: AccessRegistry): string => `${JSON.stringify(registry, null, 2)}\n`

/** The revision a registry that starts afresh takes: after every one the journal knows of. */
export function nextAccessRevision(): number {
  return readAccessJournal().entries.reduce((max, e) => Math.max(max, e.to), 0) + 1
}

export interface AccessRepairState {
  read: RegistryRead
  /** The copy, when the strict reader accepts it. */
  copy?: AccessRegistry
  /** The copy may replace the registry: it is at the revision of the last journal line. */
  restorable: boolean
  journalRevision: number | undefined
  /** The acts after the copy's revision, which restoring it would undo (all of them without a copy). */
  lost: readonly AccessJournalEntry[]
}

export async function inspectAccessRepair(): Promise<AccessRepairState> {
  const read = await readAccessRegistry()
  const copyRead = await readRegistryFile(accessRegistryCopyPath())
  const copy = copyRead.state === "ok" ? copyRead.registry : undefined
  const journal = readAccessJournal()
  return {
    read,
    ...(copy ? { copy } : {}),
    restorable: copy !== undefined && copy.revision === journal.lastRevision,
    journalRevision: journal.lastRevision,
    lost: journal.entries.filter(e => e.to > (copy?.revision ?? 0)),
  }
}

/** What can be done while the lock of the registry is held. */
export interface LockedAccess {
  read(): Promise<RegistryRead>
  /** An ordinary change of a registry that reads. `expectRevision`: the one the change was shown on. */
  write(change: RegistryChange, act: AccessAct, expectRevision?: number): Promise<AccessWritten>
  /** The first registry of a host: refused where one is there, or was ever written (that one is repaired). */
  create(change: RegistryChange, act: AccessAct): Promise<AccessWritten>
  /**
   * Replaces a registry that is missing or invalid, after putting the broken file
   * aside: with the copy (`restore`, only when it is restorable), or with what
   * `change` makes of an empty one.
   */
  repair(how: { restore: true } | { change: RegistryChange }, act: AccessAct): Promise<AccessWritten>
}

async function commit(
  current: AccessRegistry,
  next: AccessRegistry,
  from: number | null,
  act: AccessAct,
  beforeWrite: () => void = () => {},
): Promise<AccessWritten> {
  const path = accessRegistryPath()
  const ids = touched(current, next)
  try {
    appendAccessJournal({ at: (act.now ?? new Date()).toISOString(), act: act.act, ids, from, to: next.revision, via: act.via })
  } catch {
    throw new AccessWriteError("journal", "the access journal cannot be written, so nothing was changed")
  }
  const text = serialize(next)
  try {
    beforeWrite()
    chmodSync(dirname(path), 0o700)
    await writeFileDurable(path, text, { mode: 0o600 })
  } catch {
    throw new AccessWriteError("io", "writing the registry failed: check what it holds before going on")
  }
  const back = await readAccessRegistry()
  if (back.state !== "ok" || serialize(back.registry) !== text) {
    throw new AccessWriteError("io", "the registry was written but does not read back as written")
  }
  try {
    await writeFileDurable(accessRegistryCopyPath(), text, { mode: 0o600 })
  } catch {
    return { registry: next, ids, warning: "the change is written, but the copy used by repair is not up to date" }
  }
  return { registry: next, ids }
}

/** Gives a broken registry a second name, never removing it. The path itself stays until the new file replaces it. */
function setAside(path: string): void {
  let regular: boolean
  try {
    regular = lstatSync(path).isFile()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw err
  }
  const aside = join(dirname(path), `registry.broken-${new Date().toISOString().replaceAll(":", "-")}-${randomBytes(3).toString("hex")}.json`)
  if (regular) {
    linkSync(path, aside)
    chmodSync(aside, 0o600)
  } else {
    renameSync(path, aside)
  }
}

const WAS_WRITTEN = "a registry was written here before and is gone: repair it"

const locked: LockedAccess = {
  read: readAccessRegistry,

  async write(change, act, expectRevision) {
    const read = await readAccessRegistry()
    if (read.state !== "ok") throw new AccessWriteError("state", `the registry is ${read.state}: nothing was written`)
    const current = read.registry
    if (expectRevision !== undefined && current.revision !== expectRevision) {
      throw new AccessWriteError("changed", "the registry changed meanwhile: nothing was written, run the command again")
    }
    const next = planAccessChange(current, change, current.revision + 1, act.now)
    return commit(current, next, current.revision, act)
  },

  async create(change, act) {
    const read = await readAccessRegistry()
    if (read.state !== "missing") {
      throw new AccessWriteError("state", read.state === "ok" ? "a registry already exists" : "a registry exists but cannot be used: repair it")
    }
    // A new first record would overwrite the only copy of a registry that was lost.
    if (readAccessJournal().entries.length > 0) throw new AccessWriteError("state", WAS_WRITTEN)
    const next = planAccessChange(EMPTY_REGISTRY, change, 1, act.now)
    return commit(EMPTY_REGISTRY, next, null, act)
  },

  async repair(how, act) {
    const state = await inspectAccessRepair()
    if (state.read.state === "ok") throw new AccessWriteError("state", "the registry reads: there is nothing to repair")
    const path = accessRegistryPath()
    if ("restore" in how) {
      if (!state.restorable || !state.copy) {
        throw new AccessWriteError("refused", "the copy is not at the last revision of the journal, so it is not restored")
      }
      const copy = state.copy
      const next = planAccessChange(copy, c => c, copy.revision + 1, act.now)
      return commit(copy, next, copy.revision, act, () => setAside(path))
    }
    const next = planAccessChange(EMPTY_REGISTRY, how.change, nextAccessRevision(), act.now)
    return commit(EMPTY_REGISTRY, next, state.journalRevision ?? null, act, () => setAside(path))
  },
}

/** The access directory must be a real one before a lock file can live in it. Anything else there is set aside. */
function ensureAccessDirectory(): void {
  const directory = dirname(accessRegistryPath())
  try {
    if (!lstatSync(directory).isDirectory()) renameSync(directory, `${directory}.broken-${randomBytes(3).toString("hex")}`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
}

/**
 * Runs `fn` holding the registry lock. Throws `ConfigLockError` (nothing run)
 * when it cannot be had. `replaceDirectory` is for creation and repair only.
 */
export function withAccessLock<T>(fn: (access: LockedAccess) => Promise<T>, opts: { replaceDirectory?: boolean; waitMs?: number } = {}): Promise<T> {
  if (opts.replaceDirectory) ensureAccessDirectory()
  return withConfigLock(accessRegistryPath(), () => fn(locked), opts.waitMs === undefined ? {} : { waitMs: opts.waitMs })
}
