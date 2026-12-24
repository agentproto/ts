/**
 * Has a proven human ever sealed rules here? The audit journal says so
 * (`approval.rule_changed`), whatever happened to the seal file since. Read
 * incrementally: only the bytes added since the last look are scanned.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs"
import { join } from "node:path"

const MARK = "approval.rule_changed"
const seen = new Map<string, { size: number; found: boolean; tail: string }>()

export function journalHasRuleChange(dir: string): boolean {
  const path = join(dir, "audit", "audit-log.jsonl")
  if (!existsSync(path)) return false
  let size: number
  try {
    size = statSync(path).size
  } catch {
    return false
  }
  const before = seen.get(path)
  if (before?.found && size >= before.size) return true
  let from = before !== undefined && size >= before.size ? before.size : 0
  if (before !== undefined && size === before.size) return before.found
  let tail = from > 0 ? before!.tail : ""
  let found = false
  const fd = openSync(path, "r")
  try {
    const chunk = Buffer.alloc(64 * 1024)
    while (from < size) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - from), from)
      if (n <= 0) break
      from += n
      const text = tail + chunk.subarray(0, n).toString("utf8")
      if (text.includes(MARK)) { found = true; break }
      tail = text.slice(-MARK.length)
    }
  } finally {
    closeSync(fd)
  }
  seen.set(path, { size, found, tail })
  return found
}
