/**
 * The one writer of the access registry. Every change is a function from the
 * registry as it is to the next one, applied under the lock of the registry path:
 * the writer raises `revision` by one, reads the result with the same strict
 * reader that will read it back, applies the guards, writes the journal line,
 * writes the file atomically and reads it back.
 *
 * A registry that is missing or invalid is never overwritten by an ordinary
 * write: only creation (missing, and never written) and repair (missing or
 * invalid) may. Repair restores a copy only if the last journal line carries its
 * digest, and never makes the file or directory it replaces trusted again before
 * the new registry is in place.
 *
 * Where both are taken, the registry lock comes first, then the configuration
 * lock.
 */

import { createHash, randomBytes } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, renameSync } from "node:fs"
import { dirname, join } from "node:path"
import { withConfigLock } from "../config/config-lock.js"
import { writeFileDurable } from "../durable-file.js"
import { parseRegistry, type AccessRegistry } from "./format.js"
import { EMPTY_REGISTRY, refusal } from "./guards.js"
import { accessJournalPath, appendAccessJournal, readAccessJournal, type AccessJournal, type AccessJournalEntry } from "./journal.js"
import { MAX_REGISTRY_BYTES, accessRegistryCopyPath, accessRegistryPath, peekRegistryFile, readAccessRegistry, readRegistryFile, type RegistryRead } from "./read.js"

export type AccessWriteCode =
  /** A guard or the strict reader refuses the result. */
  | "refused"
  /** The registry is missing or invalid (or, for creation and repair, is not). */
  | "state"
  /** The registry is no longer the one the change was prepared on. */
  | "changed"
  /** The registry is not the one the journal last wrote, and that was not accepted. */
  | "drift"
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
  /** The files repair put aside. */
  kept?: readonly string[]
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

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

/** Names one registry: what the journal line carries, and what was shown before asking. */
export const accessRegistryDigest = (registry: AccessRegistry): string => sha256(serialize(registry))

/**
 * How the registry that reads differs from what the journal last wrote, if it
 * does: an act cut short after its line, a file changed or put back by hand, or a
 * journal that was lost.
 */
export function accessDrift(registry: AccessRegistry, journal: AccessJournal = readAccessJournal()): string | undefined {
  if (journal.unreadable) return journal.unreadable
  if (journal.lines === 0) return "the journal has no line for this registry: it was lost, or the file was put there by hand"
  if (!journal.last) return "the last line of the journal cannot be read: an act was cut short"
  const { last } = journal
  // The digest covers the revision, which the text names.
  if (last.sha256 === accessRegistryDigest(registry)) return undefined
  return (
    `the journal's last line is revision ${last.to} (${last.act}, ${last.at}) and the file, at revision ${registry.revision}, is not what it wrote: ` +
    "that act did not land, or the file was changed by hand"
  )
}

/** One drifted state: the registry file and the journal as they were read. */
export interface AcceptedDrift {
  registry: string
  journal: string
}

/** The drift of `registry`, with what names exactly the state it was found in: what a person accepts. */
export function inspectAccessDrift(
  registry: AccessRegistry,
  journal: AccessJournal = readAccessJournal(),
): { why: string; seen: AcceptedDrift; last: AccessJournalEntry | undefined } | undefined {
  const why = accessDrift(registry, journal)
  return why === undefined ? undefined : { why, seen: { registry: accessRegistryDigest(registry), journal: sha256(journal.text) }, last: journal.last }
}

const present = (path: string): boolean => {
  try {
    lstatSync(path)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT"
  }
}

/** Why a first registry may not be started here, if one was (or may have been) written before. */
export function accessWasWritten(): string | undefined {
  const journal = readAccessJournal()
  if (journal.unreadable) return journal.unreadable
  if (journal.lines > 0) return "a registry was written here before, the journal shows it"
  return present(accessRegistryCopyPath()) ? "a registry was written here before, its copy is there" : undefined
}

export interface AccessRepairState {
  read: RegistryRead
  /** The copy, when the strict reader accepts it. */
  copy?: AccessRegistry
  /** The copy may replace the registry: the last journal line carries its digest. */
  restorable: boolean
  journal: AccessJournal
  /** The acts after the copy's revision, which restoring it would undo (all of them without a copy). */
  lost: readonly AccessJournalEntry[]
  /** The revision new records would take: above the journal's, the copy's and the broken file's. */
  nextRevision: number
  /** Of everything repair looks at, to refuse to act on something else than what was shown. */
  shown: string
}

export async function inspectAccessRepair(): Promise<AccessRepairState> {
  const path = accessRegistryPath()
  const read = await readAccessRegistry()
  const journal = readAccessJournal()
  // Behind a link (or anything that is not a directory) nothing is ours to read.
  let real = false
  try {
    real = lstatSync(dirname(path)).isDirectory()
  } catch {
    // No directory: no file either.
  }
  const file = real ? await peekRegistryFile(path) : undefined
  const copyFile = real ? await peekRegistryFile(accessRegistryCopyPath()) : undefined
  const copyRead = real ? await readRegistryFile(accessRegistryCopyPath()) : undefined
  const copy = copyRead?.state === "ok" ? copyRead.registry : undefined
  return {
    read,
    ...(copy ? { copy } : {}),
    restorable: copy !== undefined && journal.last?.sha256 === accessRegistryDigest(copy),
    journal,
    lost: journal.entries.filter(e => e.to > (copy?.revision ?? 0)),
    nextRevision: 1 + Math.max(0, file?.revision ?? 0, copyFile?.revision ?? 0, ...journal.entries.map(e => e.to)),
    shown: sha256(JSON.stringify([file?.text ?? null, copyFile?.text ?? null, journal.text])),
  }
}

/** What can be done while the lock of the registry is held. */
export interface LockedAccess {
  read(): Promise<RegistryRead>
  /**
   * An ordinary change of a registry that reads. `shown`: the digest of the
   * registry the change was shown on. `acceptDrift`: the drift the person was
   * shown when they said to go on from the file; refused if the file or the
   * journal is no longer that one.
   */
  write(change: RegistryChange, act: AccessAct, on?: { shown?: string; acceptDrift?: AcceptedDrift }): Promise<AccessWritten>
  /** The first registry of a host: refused where one is there, or was ever written (that one is repaired). */
  create(change: RegistryChange, act: AccessAct): Promise<AccessWritten>
  /**
   * Replaces a registry that is missing or invalid, after putting the broken file
   * aside: with the copy as it is (`restore`, only when it is restorable), or with
   * what `change` makes of an empty one, the copy then being put aside too.
   * `shown`: what `inspectAccessRepair` said when the person was asked.
   */
  repair(how: { restore: true } | { change: RegistryChange }, act: AccessAct, shown?: string): Promise<AccessWritten>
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
    appendAccessJournal({
      at: (act.now ?? new Date()).toISOString(),
      act: act.act,
      ids,
      from,
      to: next.revision,
      sha256: accessRegistryDigest(next),
      via: act.via,
    })
  } catch {
    throw new AccessWriteError("journal", `the access journal (${accessJournalPath()}) cannot be written, so nothing was changed`)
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

/**
 * Moves a file out of the way, never removing it, and only then makes it the
 * owner's alone: under its own name it must never become one that reads.
 * Returns its new path, or nothing when there was no file.
 */
function setAside(path: string, label: string): string | undefined {
  if (!present(path)) return undefined
  const aside = join(dirname(path), `${label}-${new Date().toISOString().replaceAll(":", "-")}-${randomBytes(3).toString("hex")}.json`)
  renameSync(path, aside)
  if (lstatSync(aside).isFile()) chmodSync(aside, 0o600)
  return aside
}

const WAS_WRITTEN = "repair it"
const CHANGED = "it changed meanwhile: nothing was written, run the command again"

const locked: LockedAccess = {
  read: readAccessRegistry,

  async write(change, act, on = {}) {
    const read = await readAccessRegistry()
    if (read.state !== "ok") throw new AccessWriteError("state", `the registry is ${read.state}: nothing was written`)
    const current = read.registry
    if (on.shown !== undefined && accessRegistryDigest(current) !== on.shown) throw new AccessWriteError("changed", CHANGED)
    const journal = readAccessJournal()
    if (journal.unreadable) throw new AccessWriteError("journal", `${journal.unreadable}, so nothing was changed`)
    const accepted = on.acceptDrift
    if (accepted && (accepted.registry !== accessRegistryDigest(current) || accepted.journal !== sha256(journal.text))) {
      throw new AccessWriteError("changed", CHANGED)
    }
    const drift = accessDrift(current, journal)
    if (drift !== undefined && !accepted) throw new AccessWriteError("drift", drift)
    const next = planAccessChange(current, change, current.revision + 1, act.now)
    return commit(current, next, current.revision, act)
  },

  async create(change, act) {
    const read = await readAccessRegistry()
    if (read.state !== "missing") {
      throw new AccessWriteError("state", read.state === "ok" ? "a registry already exists" : "a registry exists but cannot be used: repair it")
    }
    // A new first record would take the place of a registry that was lost.
    const written = accessWasWritten()
    if (written !== undefined) throw new AccessWriteError("state", `${written}: ${WAS_WRITTEN}`)
    const next = planAccessChange(EMPTY_REGISTRY, change, 1, act.now)
    return commit(EMPTY_REGISTRY, next, null, act)
  },

  async repair(how, act, shown) {
    const state = await inspectAccessRepair()
    if (state.read.state === "ok") throw new AccessWriteError("state", "the registry reads: there is nothing to repair")
    if (shown !== undefined && state.shown !== shown) throw new AccessWriteError("changed", CHANGED)
    if (state.journal.unreadable) throw new AccessWriteError("journal", `${state.journal.unreadable}, so nothing was changed`)
    const path = accessRegistryPath()
    const kept: string[] = []
    const keep = (file: string, label: string): void => {
      const aside = setAside(file, label)
      if (aside !== undefined) kept.push(aside)
    }
    if ("restore" in how) {
      if (!state.restorable || !state.copy) {
        throw new AccessWriteError("refused", "the last line of the journal does not carry the copy's digest, so it is not restored")
      }
      // Byte for byte what the writer wrote, so a repair cut short can be run again.
      const done = await commit(state.copy, state.copy, state.copy.revision, act, () => keep(path, "registry.broken"))
      return { ...done, kept }
    }
    const next = planAccessChange(EMPTY_REGISTRY, how.change, state.nextRevision, act.now)
    const done = await commit(EMPTY_REGISTRY, next, state.journal.last?.to ?? null, act, () => {
      keep(path, "registry.broken")
      keep(accessRegistryCopyPath(), "registry.copy-replaced")
    })
    return { ...done, kept }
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
