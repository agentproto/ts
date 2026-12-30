/**
 * One lock for every writer of `config.json` (the CLI, the daemon's tools, the host), so a read-change-write by one never lands on top of
 * another's: `config set` that read the file before a revoke must not write it back after it.
 *
 * The lock is held by the operating system through SQLite: the writer opens `<config>.lock` as a SQLite database and starts an EXCLUSIVE
 * transaction, which takes an OS file lock for as long as the transaction lives. The system drops it when the holder exits, however it exits
 * (`kill -9` included), so there is nothing to detect as stale, no pid to check (a reused pid means nothing), no takeover and no cleanup. Nothing is
 * ever written to that file: it only carries the lock.
 *  - waiting is bounded and never blocks the event loop: the attempt does not wait inside SQLite (`timeout: 0`), it is retried every few
 *    milliseconds until the deadline, then `ConfigLockError` (nothing run, nothing written);
 *  - if `node:sqlite` is not there, the answer is the same refusal. There is NO write without the lock.
 * Imports nothing but `node:` modules, so a test can load it in a child process.
 *
 * `commitIf` of `saveConfig` stays the last guard against a writer that does not take this lock (an editor).
 */

import { closeSync, mkdirSync, openSync } from "node:fs"
import { dirname } from "node:path"

/** Refusal to write: the lock could not be taken in time, or at all. The message is fixed text; nothing was written. */
export class ConfigLockError extends Error {
  readonly reason: "busy" | "unavailable"
  constructor(reason: "busy" | "unavailable") {
    super(
      reason === "busy"
        ? "another process is writing the configuration; nothing was written, try again in a moment"
        : "the configuration lock cannot be taken; nothing was written",
    )
    this.name = "ConfigLockError"
    this.reason = reason
  }
}

/** How long a writer waits for the lock before refusing. */
export const CONFIG_LOCK_WAIT_MS = 5_000
const POLL_MS = 10

interface Db { exec(sql: string): void; close(): void }
type DbCtor = new (path: string, options?: { timeout?: number }) => Db

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function isBusy(error: unknown): boolean {
  const e = error as { errcode?: number; message?: string }
  return e.errcode === 5 || e.errcode === 6 || /locked|busy/i.test(e.message ?? "")
}

function openLockDb(path: string): Db {
  const sqlite = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:sqlite") as { DatabaseSync?: DbCtor } | undefined
  if (sqlite?.DatabaseSync === undefined) throw new ConfigLockError("unavailable")
  // Created owner-only, and only when it is missing, before SQLite opens it (it would otherwise use the process umask). RULE: nothing else in this
  // process ever opens and then closes this file outside SQLite: on POSIX, closing ANY descriptor of a file drops ALL of the process's fcntl locks on it,
  // SQLite's included, and a second writer of this same process would let go of the first one's lock without SQLite noticing. With "wx" a call that
  // finds the file there does not touch it; the first call creates and closes a file nobody holds a lock on yet (it did not exist), unless it is
  // deleted meanwhile, which nothing here does and nobody should.
  try {
    closeSync(openSync(path, "wx", 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  return new sqlite.DatabaseSync(path, { timeout: 0 })
}

async function acquire(path: string, waitMs: number): Promise<Db> {
  const deadline = Date.now() + waitMs
  let db: Db
  try {
    db = openLockDb(path)
  } catch (error) {
    throw error instanceof ConfigLockError ? error : new ConfigLockError("unavailable")
  }
  for (;;) {
    try {
      db.exec("BEGIN EXCLUSIVE")
      return db
    } catch (error) {
      if (!isBusy(error)) {
        db.close()
        throw new ConfigLockError("unavailable")
      }
    }
    if (Date.now() > deadline) {
      db.close()
      throw new ConfigLockError("busy")
    }
    await sleep(POLL_MS)
  }
}

/**
 * Runs `fn` holding the configuration lock for `configPath`. Throws `ConfigLockError` (nothing run, nothing written) when the lock cannot be
 * had within `waitMs`. Creates the configuration's directory first when it is missing (a fresh install).
 */
export async function withConfigLock<T>(configPath: string, fn: () => Promise<T>, opts: { waitMs?: number } = {}): Promise<T> {
  try {
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 })
  } catch {
    throw new ConfigLockError("unavailable")
  }
  const db = await acquire(`${configPath}.lock`, opts.waitMs ?? CONFIG_LOCK_WAIT_MS)
  try {
    return await fn()
  } finally {
    try {
      db.exec("ROLLBACK")
    } catch {
      // the connection is closed next, which drops the lock either way
    }
    db.close()
  }
}
