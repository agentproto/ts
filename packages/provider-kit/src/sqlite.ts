import { loadModule } from "./load-module.js"

/** A prepared statement, as far as callers here use it. */
export interface SqliteStatement {
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
  run(...params: unknown[]): unknown
}

/** An open `node:sqlite` database. */
export interface SqliteDb {
  prepare(sql: string): SqliteStatement
  close(): void
}

export interface OpenSqliteOptions {
  /** Open without write access. Default false. */
  readOnly?: boolean
}

interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDb
}

function isSqliteModule(mod: unknown): mod is SqliteModule {
  return typeof mod === "object" && mod !== null && typeof (mod as { DatabaseSync?: unknown }).DatabaseSync === "function"
}

// `node:sqlite` has no unprefixed name: a bundler that strips `node:` turns a
// literal specifier into a missing `sqlite` package. Building the specifier at
// runtime keeps the prefix.
const NODE_SQLITE = ["node", "sqlite"].join(":")

/**
 * Open a `node:sqlite` database (Node 22.5+). Rejects when the builtin is
 * missing, so callers decide whether that is fatal or a soft "unavailable".
 */
export async function openSqlite(path: string, options: OpenSqliteOptions = {}): Promise<SqliteDb> {
  const { DatabaseSync } = await loadModule(NODE_SQLITE, isSqliteModule)
  return new DatabaseSync(path, { readOnly: options.readOnly ?? false })
}
