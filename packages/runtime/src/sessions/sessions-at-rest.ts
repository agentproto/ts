/**
 * How `sessions.json` is protected on disk.
 *
 *  - The file (and its tmp / quarantined siblings) is owner-only (0600).
 *  - Values that routinely carry secrets are sealed (AES-256-GCM): every MCP
 *    mount `env` / `headers` value and `args` element, a mount URL with userinfo
 *    or a query, and every `ptyResumeEnv` value. Names stay readable.
 *
 * Sealed rather than redacted because restart / resume needs the real values
 * back after a daemon restart. The key is a 0600 file under `<home>/keys/`, apart
 * from the history, so a copied or shared `sessions.json` discloses nothing.
 *
 * Limit: a program running as the same user can read the key.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

export const PRIVATE_FILE_MODE = 0o600

const PREFIX = "agentproto-sealed:v1:"
const SEALED = /^agentproto-sealed:v1:[A-Za-z0-9_-]{38,}$/
const KEY_BYTES = 32

export const sealKeyPath = (home: string): string => join(home, "keys", "sessions-seal.key")

const keys = new Map<string, Buffer>()
let warnedUnreadable = false

const readKey = (path: string): Buffer | undefined => {
  let key: Buffer
  try {
    key = readFileSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw err
  }
  if (key.length !== KEY_BYTES) throw new Error(`session seal key ${path} is not ${KEY_BYTES} bytes`)
  return key
}

/** Publishes a complete key file or nothing: two daemons racing agree on one. */
function createKey(path: string): Buffer {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`
  writeFileSync(tmp, randomBytes(KEY_BYTES), { mode: PRIVATE_FILE_MODE, flag: "wx" })
  try {
    linkSync(tmp, path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
  } finally {
    unlinkSync(tmp)
  }
  return readKey(path)!
}

function keyFor(home: string, create: boolean): Buffer | undefined {
  const path = sealKeyPath(home)
  const key = keys.get(path) ?? readKey(path) ?? (create ? createKey(path) : undefined)
  if (key) keys.set(path, key)
  return key
}

const subKey = (key: Buffer, use: string): Buffer => createHmac("sha256", key).update(use).digest()

/** Deterministic (IV derived from the value), so an unchanged snapshot stays
 *  byte-identical and the bucket writer can still skip it. */
function seal(value: string, home: string): string {
  if (SEALED.test(value)) return value
  const key = keyFor(home, true)!
  const iv = subKey(subKey(key, "iv"), value).subarray(0, 12)
  const cipher = createCipheriv("aes-256-gcm", subKey(key, "enc"), iv)
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")
}

/** A value that cannot be opened (key lost or replaced) is kept sealed, so the
 *  next persist does not destroy what a restored key could still read. */
function unseal(value: string, home: string): string {
  if (!SEALED.test(value)) return value
  try {
    const key = keyFor(home, false)
    if (!key) throw new Error("missing key")
    const raw = Buffer.from(value.slice(PREFIX.length), "base64url")
    const decipher = createDecipheriv("aes-256-gcm", subKey(key, "enc"), raw.subarray(0, 12))
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")
  } catch {
    if (!warnedUnreadable) console.warn(`[sessions] sealed values cannot be opened with ${sealKeyPath(home)}; kept sealed`)
    warnedUnreadable = true
    return value
  }
}

type Transform = (value: string) => string

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

const mapValues = (record: Record<string, unknown>, fn: Transform): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).map(([k, v]) => [k, typeof v === "string" ? fn(v) : v]))

const carriesSecret = (ref: string): boolean => {
  try {
    const url = new URL(ref)
    return !!(url.username || url.password || url.search)
  } catch {
    return false // a stdio command, not a URL
  }
}

function mapServer(server: unknown, fn: Transform, sealing: boolean): unknown {
  if (!isObject(server)) return server
  const { ref, env, headers, args } = server
  return {
    ...server,
    ...(typeof ref === "string" && (!sealing || carriesSecret(ref)) ? { ref: fn(ref) } : {}),
    ...(isObject(env) ? { env: mapValues(env, fn) } : {}),
    ...(isObject(headers) ? { headers: mapValues(headers, fn) } : {}),
    ...(Array.isArray(args) ? { args: args.map(a => (typeof a === "string" ? fn(a) : a)) } : {}),
  }
}

/** A copy of `row` with its secret-bearing values transformed; the row itself
 *  when it has none. Never mutates the input (the live descriptor). */
function mapRow<T>(row: T, fn: Transform, sealing: boolean): T {
  if (!isObject(row)) return row
  const { mcpServers, ptyResumeEnv } = row
  if (!Array.isArray(mcpServers) && !isObject(ptyResumeEnv)) return row
  return {
    ...row,
    ...(Array.isArray(mcpServers) ? { mcpServers: mcpServers.map(s => mapServer(s, fn, sealing)) } : {}),
    ...(isObject(ptyResumeEnv) ? { ptyResumeEnv: mapValues(ptyResumeEnv, fn) } : {}),
  }
}

/** A session row as it may be written to disk. `home` owns the key. */
export const sealRow = <T>(row: T, home: string): T => mapRow(row, v => seal(v, home), true)

/** The inverse of {@link sealRow}; a plaintext (pre-sealing) row passes through. */
export const unsealRow = <T>(row: T, home: string): T => mapRow(row, v => unseal(v, home), false)

const restrict = (path: string): void => {
  try {
    if (statSync(path).mode & 0o077) chmodSync(path, PRIVATE_FILE_MODE)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[sessions] could not restrict ${path} to its owner: ${(err as Error).message}`)
    }
  }
}

/** Make an existing history file, and the copies left beside it, owner-only.
 *  Permissions only: no content is touched. */
export function hardenHistoryFile(path: string): void {
  restrict(path)
  const name = basename(path)
  try {
    for (const entry of readdirSync(dirname(path))) {
      if (entry.startsWith(`${name}.corrupt-`) || entry.startsWith(`${name}.tmp.`)) restrict(join(dirname(path), entry))
    }
  } catch {
    // No directory yet, so nothing to restrict.
  }
}

interface Snapshot {
  savedAt: string
  sessions: readonly unknown[]
}

const snapshotText = ({ savedAt, sessions }: Snapshot, home: string): string =>
  JSON.stringify({ savedAt, sessions: sessions.map(row => sealRow(row, home)) }, null, 2) + "\n"

/** The single pooled snapshot (a pinned `persistPath`). `mode` only applies on
 *  creation, hence the chmod before writing into a pre-existing file. */
export async function writePooledSnapshot(path: string, snapshot: Snapshot): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await chmod(path, PRIVATE_FILE_MODE).catch(() => undefined)
  await writeFile(path, snapshotText(snapshot, dirname(path)), { mode: PRIVATE_FILE_MODE })
}

/** Sync twin of {@link writePooledSnapshot} for the shutdown path. */
export function writePooledSnapshotSync(path: string, snapshot: Snapshot): void {
  mkdirSync(dirname(path), { recursive: true })
  restrict(path)
  writeFileSync(path, snapshotText(snapshot, dirname(path)), { mode: PRIVATE_FILE_MODE })
}
