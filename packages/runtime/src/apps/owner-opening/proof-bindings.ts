import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs"
import { dirname } from "node:path"
import type { DatabaseSync } from "node:sqlite"

import { MAX_PROOF_BINDINGS, type ProofBindingMode, type ProofBindingResult, type ProofBindingStore } from "./stores.js"

/** One database per runtime home so processes using the same owner configuration agree on the first binding. */
export class DurableProofBindings implements ProofBindingStore {
  /** `clock` is read again once the write lock is held: another process's cleanup may have run since the caller took `nowMs`. */
  constructor(private readonly path: string, private readonly max = MAX_PROOF_BINDINGS, private readonly clock?: () => number) {}

  bind(hash: string, appId: string, expiresAtMs: number, nowMs: number, mode: ProofBindingMode = "app"): ProofBindingResult {
    if (expiresAtMs <= nowMs) return "expired"
    let db: DatabaseSync | undefined
    try {
      const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined
      if (!sqlite) return "unavailable"
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      const fd = openSync(this.path, constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) return "unavailable"
      } finally {
        closeSync(fd)
      }

      db = new sqlite.DatabaseSync(this.path)
      db.exec(`
        PRAGMA synchronous = FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS proof_bindings (
          hash TEXT PRIMARY KEY NOT NULL,
          app_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );
      `)
      const heldAtMs = Math.max(nowMs, this.clock?.() ?? nowMs)
      const result = expiresAtMs <= heldAtMs ? "expired" : this.bindInTransaction(db, hash, appId, expiresAtMs, heldAtMs, mode)
      db.exec("COMMIT")
      return result
    } catch {
      // Leaving a transaction open rolls it back on close. A storage failure never issues a code or grant.
      return "unavailable"
    } finally {
      db?.close()
    }
  }

  private bindInTransaction(db: DatabaseSync, hash: string, appId: string, expiresAtMs: number, nowMs: number, mode: ProofBindingMode): ProofBindingResult {
    const binding = db.prepare("SELECT app_id, mode FROM proof_bindings WHERE hash = ? AND expires_at_ms > ?").get(hash, nowMs)
    if (binding) return mode !== "launcher" && binding.mode === mode && binding.app_id === appId ? "bound" : "other_app"

    db.prepare("DELETE FROM proof_bindings WHERE expires_at_ms <= ?").run(nowMs)
    const count = db.prepare("SELECT COUNT(*) AS count FROM proof_bindings").get()?.count as number
    if (count >= this.max) return "full"
    db.prepare("INSERT INTO proof_bindings (hash, app_id, mode, expires_at_ms) VALUES (?, ?, ?, ?)").run(hash, appId, mode, expiresAtMs)
    return "bound"
  }
}
