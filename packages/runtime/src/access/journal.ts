/**
 * The journal of the access registry: one line per act, appended and flushed
 * BEFORE the registry is changed, so no change is ever without its line. A line
 * is an intent: an act cut short after it leaves a line for a revision that was
 * never written, which repair reads as "cannot tell" and treats with care.
 *
 * A line holds ids only, never a name, an account or a secret. The file is for
 * the owner alone (0600) and is only ever appended to.
 */

import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs"
import { dirname } from "node:path"
import { agentprotoPath } from "../agentproto-home.js"
import { ensurePrivateFileModeSync } from "../durable-file.js"

export interface AccessJournalEntry {
  at: string
  act: string
  /** The ids of the persons and bindings the act touches. */
  ids: readonly string[]
  /** The revision before the act, `null` when there was no registry to go from. */
  from: number | null
  to: number
  /** The entry the act came through: a provider id. */
  via: string
}

export function accessJournalPath(): string {
  return agentprotoPath("logs", "access-audit.jsonl")
}

/** Appends one line and flushes it. Throws when the journal cannot be written. */
export function appendAccessJournal(entry: AccessJournalEntry): void {
  const path = accessJournalPath()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // NOFOLLOW and NONBLOCK: a symlink or a pipe planted there is refused, not followed or waited on.
  const fd = openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw new Error("the access journal is not a file of the current user")
    ensurePrivateFileModeSync(fd)
    // A line torn by an earlier crash is closed first, so this one stays readable.
    const last = Buffer.alloc(1)
    const torn = stat.size > 0 && readSync(fd, last, 0, 1, stat.size - 1) === 1 && last[0] !== 0x0a
    writeSync(fd, `${torn ? "\n" : ""}${JSON.stringify(entry)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export interface AccessJournal {
  /** The lines that can be read, oldest first. */
  entries: readonly AccessJournalEntry[]
  /** The revision of the last line; `undefined` when there is none or it cannot be read. */
  lastRevision: number | undefined
}

function parseLine(line: string): AccessJournalEntry | undefined {
  try {
    const entry = JSON.parse(line) as AccessJournalEntry
    return Number.isSafeInteger(entry.to) && typeof entry.act === "string" && Array.isArray(entry.ids) ? entry : undefined
  } catch {
    return undefined
  }
}

export function readAccessJournal(): AccessJournal {
  let text = ""
  try {
    text = readFileSync(accessJournalPath(), "utf8")
  } catch {
    // No journal, or an unreadable one: nothing can be told from it.
  }
  const parsed = text.split("\n").filter(line => line !== "").map(parseLine)
  return {
    entries: parsed.filter(entry => entry !== undefined),
    lastRevision: parsed.at(-1)?.to,
  }
}
