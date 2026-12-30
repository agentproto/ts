/**
 * The journal of the access registry: one line per act, appended and flushed
 * BEFORE the registry is changed, so no change is ever without its line. A line
 * is an intent: an act cut short after it leaves a line for a revision that was
 * never written, which repair reads as "cannot tell" and treats with care.
 *
 * A line holds ids and a digest only, never a name, an account or a secret. The
 * file is for the owner alone (0600) and is only ever appended to. It is read
 * with the same care as the registry: a journal that is there but cannot be
 * trusted is reported as such, never taken for an empty one.
 */

import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs"
import { dirname } from "node:path"
import { agentprotoPath } from "../agentproto-home.js"
import { ensurePrivateFileModeSync } from "../durable-file.js"
import { untrusted } from "./read.js"

export const MAX_JOURNAL_BYTES = 16 * 1024 * 1024

export interface AccessJournalEntry {
  at: string
  act: string
  /** The ids of the persons and bindings the act touches. */
  ids: readonly string[]
  /** The revision before the act, `null` when there was no registry to go from. */
  from: number | null
  to: number
  /** Of the registry text the act writes. A line without one vouches for no file. */
  sha256?: string
  /** The entry the act came through: a provider id. */
  via: string
}

export function accessJournalPath(): string {
  return agentprotoPath("logs", "access-audit.jsonl")
}

// NOFOLLOW and NONBLOCK: a symlink or a pipe planted there is refused, not followed or waited on.
const CAREFUL = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

/** The open file, when it is one the journal can be. */
function checked(fd: number): { size: number } {
  const stat = fstatSync(fd)
  if (!stat.isFile()) throw new Error("the access journal is not a regular file")
  const distrust = untrusted(stat, "the access journal")
  if (distrust) throw new Error(distrust)
  if (stat.size > MAX_JOURNAL_BYTES) throw new Error("the access journal is too large")
  return stat
}

/** Appends one line and flushes it. Throws when the journal cannot be written. */
export function appendAccessJournal(entry: AccessJournalEntry): void {
  const path = accessJournalPath()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const fd = openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | CAREFUL, 0o600)
  try {
    const { size } = checked(fd)
    ensurePrivateFileModeSync(fd)
    // A line torn by an earlier crash is closed first, so this one stays readable.
    const last = Buffer.alloc(1)
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a
    const line = Buffer.from(`${torn ? "\n" : ""}${JSON.stringify(entry)}\n`)
    for (let written = 0; written < line.length; ) {
      const more = writeSync(fd, line, written, line.length - written)
      if (more <= 0) throw new Error("the access journal took only part of a line")
      written += more
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export interface AccessJournal {
  /** The lines that can be read, oldest first. */
  entries: readonly AccessJournalEntry[]
  /** The last line, when it can be read. */
  last: AccessJournalEntry | undefined
  /** How many lines there are, readable or not. */
  lines: number
  /** Why a journal that is there cannot be used. There is then no line to go by. */
  unreadable?: string
  /** The file as read, to compare what was shown with what is there. */
  text: string
}

function parseLine(line: string): AccessJournalEntry | undefined {
  try {
    const entry = JSON.parse(line) as AccessJournalEntry
    return Number.isSafeInteger(entry.to) && typeof entry.act === "string" && Array.isArray(entry.ids) ? entry : undefined
  } catch {
    return undefined
  }
}

const nothing = (unreadable?: string): AccessJournal => ({ entries: [], last: undefined, lines: 0, text: "", ...(unreadable ? { unreadable } : {}) })

export function readAccessJournal(): AccessJournal {
  let text: string
  try {
    const path = accessJournalPath()
    if (!lstatSync(path).isFile()) return nothing("the access journal is not a regular file")
    const fd = openSync(path, constants.O_RDONLY | CAREFUL)
    try {
      checked(fd)
      text = readFileSync(fd, "utf8")
    } finally {
      closeSync(fd)
    }
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException
    return code === "ENOENT" ? nothing() : nothing(code ? "the access journal cannot be read" : message)
  }
  const parsed = text.split("\n").filter(line => line !== "").map(parseLine)
  return { entries: parsed.filter(entry => entry !== undefined), last: parsed.at(-1), lines: parsed.length, text }
}
