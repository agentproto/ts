/**
 * Shared read-only SQLite plumbing for the native transcript stores
 * (hermes, opencode, mastracode-inprocess). Kept in one module so each store
 * doesn't reinvent the experimental-module guard and the ENOENT/BUSY error
 * mapping — and so transcript-export.ts stays under its freeze cap.
 */

// esbuild (via tsup) strips the `node:` prefix from builtin imports. Most
// builtins work without it, but `node:sqlite` has NO unprefixed name —
// `import('sqlite')` fails at runtime. A computed specifier dodges the
// static analysis so the prefix survives bundling.
const NODE_SQLITE = "node:" + "sqlite"
export async function importNodeSqlite(): Promise<typeof import("node:sqlite")> {
  return import(/* @vite-ignore */ NODE_SQLITE)
}

/** The handle type `withRetryOnBusy` operates on. */
export type SqliteDb = InstanceType<(typeof import("node:sqlite"))["DatabaseSync"]>

export function withRetryOnBusy<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    const msg = String(err)
    if (msg.includes("SQLITE_BUSY") || msg.includes("database is locked")) {
      // One brief retry — the lock is usually transient
      try {
        return fn()
      } catch {
        throw new Error(
          `sqlite: database is locked. The agent may be actively writing. Try again.`,
        )
      }
    }
    throw err
  }
}

/** Generic read-only sqlite open. `label` is the provider name used in the
 *  error strings. Returns the same handle type `withRetryOnBusy` operates on. */
export async function openReadonlySqlite(dbPath: string, label: string): Promise<SqliteDb> {
  let DatabaseSync: (typeof import("node:sqlite"))["DatabaseSync"]
  try {
    const sqlite = await importNodeSqlite()
    DatabaseSync = sqlite.DatabaseSync
  } catch {
    throw new Error(`${label}: node:sqlite unavailable. Requires Node.js ≥22.5.0.`)
  }
  try {
    return new DatabaseSync(dbPath, { readOnly: true })
  } catch (err) {
    const msg = String(err)
    if (
      (err as NodeJS.ErrnoException).code === "ENOENT" ||
      msg.includes("unable to open database file")
    ) {
      throw new Error(`${label}: database not found at ${dbPath}. Has ${label} been run at least once?`)
    }
    if (msg.includes("SQLITE_BUSY") || msg.includes("database is locked")) {
      throw new Error(`${label}: database is locked (SQLITE_BUSY). It may be writing. Try again in a moment.`)
    }
    throw err
  }
}
