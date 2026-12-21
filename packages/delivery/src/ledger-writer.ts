import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import { dirname } from "node:path"

import type { LedgerLine } from "./ledger.js"

/** The ledger file every producer appends to under `<agentprotoHome()>`. */
export const DELIVERY_LEDGER_FILE = "delivery-ledger.jsonl"

/** At this size the live ledger is renamed to `<path>.1` (one generation) and a new file starts. */
export const DELIVERY_LEDGER_MAX_BYTES = 16 * 1024 * 1024

/** Append exactly one JSON line. Never throws: a failed ledger write must
 *  never change what was delivered. When the live file would exceed `maxBytes`,
 *  it is rotated to `<path>.1` first (one generation kept, no `.2`). */
export function appendLedgerLine(path: string, line: LedgerLine, opts: { maxBytes?: number } = {}): void {
  try {
    const maxBytes = opts.maxBytes ?? DELIVERY_LEDGER_MAX_BYTES
    mkdirSync(dirname(path), { recursive: true })
    const text = JSON.stringify(line) + "\n"
    let size = 0
    try {
      size = statSync(path).size
    } catch {
      size = 0
    }
    // Rotate only when there is existing content; an over-large single line is still written.
    if (size > 0 && size + Buffer.byteLength(text) > maxBytes) {
      try {
        renameSync(path, `${path}.1`)
      } catch {
        // If rotation fails, keep writing to the live file rather than losing the line.
      }
    }
    appendFileSync(path, text, { mode: 0o600 })
  } catch {
    // Recording only.
  }
}
