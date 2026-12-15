import { readFile } from "node:fs/promises"
import type { Pool } from "pg"

export interface PostgresNamespace {
  /** Defaults to billing in schema mode and public in prefix mode. */
  schema?: string
  /** Use an existing schema and prepend this prefix to every table and index. */
  tablePrefix?: string
}

export interface MigrationOptions extends PostgresNamespace {
  /** Apply up to this version. The default applies every shipped migration. */
  throughVersion?: number
}

const files = ["0000-bootstrap.sql", "0001-journal.sql", "0002-billing-state.sql", "0003-overdraft-limit.sql", "0004-limit-asset-not-fiat.sql", "0005-cap-usage.sql", "0006-limit-asset-form.sql", "0007-cap-settlement.sql", "0008-deferrable-lot-guards.sql"] as const

function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(value) || value.length > 63) {
    throw new Error(`Invalid Postgres identifier: ${value}`)
  }
  return `"${value}"`
}

export function namespace(options: PostgresNamespace) {
  const prefix = options.tablePrefix ?? ""
  if (options.tablePrefix !== undefined) identifier(prefix)
  const schema = options.schema ?? (prefix ? "public" : "billing")
  const qualified = identifier(schema)
  return {
    key: `${schema}:${prefix}`,
    table: (name: string) => `${qualified}.${identifier(prefix + name)}`,
    render: (sql: string) => sql
      .replace("CREATE SCHEMA IF NOT EXISTS billing;", prefix ? "" : `CREATE SCHEMA IF NOT EXISTS ${qualified};`)
      .replace(/\bbilling\.([a-z_]+)\b/g, (_, name: string) => `${qualified}.${identifier(prefix + name)}`)
      .replace(/\bCREATE INDEX ([a-z_]+) ON/g, (_, name: string) => `CREATE INDEX ${identifier(prefix + name)} ON`),
  }
}

export async function applyMigrations(pool: Pool, options: MigrationOptions = {}): Promise<number[]> {
  const names = namespace(options)
  const target = options.throughVersion ?? files.length - 1
  if (!Number.isInteger(target) || target < 0 || target >= files.length) {
    throw new RangeError(`Unknown billing migration version: ${target}`)
  }
  const client = await pool.connect()
  let discard = false
  try {
    // READ COMMITTED: under repeatable read the snapshot would predate the advisory lock
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`agentproto:billing:${names.key}`])
    const run = async (file: typeof files[number]) => {
      const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8")
      await client.query(names.render(sql))
    }
    await run(files[0])
    const result = await client.query<{ version: number; name: string }>(
      `SELECT version, name FROM ${names.table("schema_version")} ORDER BY version`,
    )
    for (const [i, row] of result.rows.entries()) {
      if (row.version !== i + 1 || files[row.version] !== row.name) {
        throw new Error(`Unexpected billing migration history at version ${row.version}: ${row.name}`)
      }
    }
    const applied: number[] = []
    for (let version = result.rows.length + 1; version <= target; version++) {
      await run(files[version]!)
      applied.push(version)
    }
    await client.query("COMMIT")
    return applied
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true })
    throw error
  } finally {
    client.release(discard)
  }
}
