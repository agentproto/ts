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
 * from the history, so a copied `sessions.json` on its own discloses nothing: no
 * key, no plaintext.
 *
 * Each value is sealed under a fresh random IV, so two rows carrying the same
 * secret do not carry the same ciphertext — equality between secrets is not
 * observable in the file. The one place a ciphertext can repeat is inside a
 * single bucket: `bucket-writer.ts` caches the sealed text of its cold tier for
 * as long as those rows are unchanged, so a cold row keeps its bytes across
 * rewrites of that bucket.
 *
 * A value already sealed passes through on the way back to disk, even when this
 * home's key cannot open it: that is what lets a rotated or lost key stay
 * recoverable (see `seal`). The cost is that a secret whose own value is a
 * well-formed sealed blob is stored as it is.
 *
 * Limits: a program running as the same user can read the key, and an attacker
 * who has read the key can decrypt everything written under it.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

export const PRIVATE_FILE_MODE = 0o600

const PREFIX = "agentproto-sealed:v1:"
const SEALED = /^agentproto-sealed:v1:[A-Za-z0-9_-]{38,}$/
const KEY_BYTES = 32

export const sealKeyPath = (home: string): string => join(home, "keys", "sessions-seal.key")

interface CachedKey {
  key: Buffer
  ino: number
  size: number
  mtimeMs: number
}

const keys = new Map<string, CachedKey>()
const warnedUnreadable = new Set<string>()

/** The key file, narrowed to its owner before it is read. A symlink is refused
 *  rather than followed: the key must be a regular file this home holds, and a
 *  link pointing elsewhere would put the ciphertext and the key in different
 *  places (the `ensureOperatorCredentialFile` rule, same reason). */
const readKey = (path: string): Buffer | undefined => {
  let stats: Stats
  try {
    stats = lstatSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw err
  }
  if (stats.isSymbolicLink()) throw new Error(`session seal key ${path} is a symlink; refusing to use it`)
  if (!stats.isFile()) throw new Error(`session seal key ${path} is not a regular file`)
  if (stats.mode & 0o077) chmodSync(path, PRIVATE_FILE_MODE)
  const key = readFileSync(path)
  if (key.length !== KEY_BYTES) throw new Error(`session seal key ${path} is not ${KEY_BYTES} bytes`)
  keys.set(path, { key, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs })
  return key
}

/** Whether the cache still describes what is on disk. A deleted, replaced or
 *  rewritten key file fails this, so it takes effect on the next lookup instead
 *  of being masked by the cache for the rest of the process's life. */
const stillOnDisk = (path: string, cached: CachedKey): boolean => {
  try {
    const now = lstatSync(path)
    return now.ino === cached.ino && now.size === cached.size && now.mtimeMs === cached.mtimeMs
  } catch {
    return false
  }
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
  const cached = keys.get(path)
  if (cached && stillOnDisk(path, cached)) return cached.key
  keys.delete(path)
  return create ? (readKey(path) ?? createKey(path)) : readKey(path)
}

const subKey = (key: Buffer, use: string): Buffer => createHmac("sha256", key).update(use).digest()

/** Opens a sealed value with `key`; `undefined` when it is not sealed at all, or
 *  not something this key opens. */
function open(value: string, key: Buffer): string | undefined {
  if (!SEALED.test(value)) return undefined
  try {
    const raw = Buffer.from(value.slice(PREFIX.length), "base64url")
    const decipher = createDecipheriv("aes-256-gcm", subKey(key, "enc"), raw.subarray(0, 12))
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")
  } catch {
    return undefined
  }
}

/** Seals under a fresh random IV, so equal secrets do not produce equal
 *  ciphertext. A value that is already sealed passes through untouched.
 *
 *  That pass-through is what keeps a rotated or lost key recoverable: ciphertext
 *  this home's key cannot open is indistinguishable from plaintext that merely
 *  starts with the sealed prefix, and wrapping it would bury the old bytes under
 *  a new layer — the restored key would then open the outer layer and hand back
 *  ciphertext, and every persist would add one more. Recovery wins over the
 *  lookalike case: a secret whose value is itself a well-formed sealed blob is
 *  written as it is. */
function seal(value: string, home: string): string {
  if (SEALED.test(value)) return value
  const key = keyFor(home, true)!
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", subKey(key, "enc"), iv)
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")
}

/** A value that cannot be opened (key lost or replaced, or a key file this home
 *  refuses) is kept sealed, so the next persist does not destroy what a restored
 *  key could still read. Warned once per key path, so a second home's failure
 *  still gets said out loud. */
function unseal(value: string, home: string): string {
  if (!SEALED.test(value)) return value
  // A key file that fails validation (symlink, wrong size) must not take the
  // boot down with it: the read path keeps the value sealed, like any other
  // unreadable key. The write path still fails closed — it will not persist
  // secrets it cannot seal.
  const opened = ((): string | undefined => {
    try {
      const key = keyFor(home, false)
      return key ? open(value, key) : undefined
    } catch {
      return undefined
    }
  })()
  if (opened !== undefined) return opened
  const path = sealKeyPath(home)
  if (!warnedUnreadable.has(path)) {
    warnedUnreadable.add(path)
    console.warn(`[sessions] sealed values cannot be opened with ${path}; kept sealed`)
  }
  return value
}

type Transform = (value: string) => string

/** Identifies the key in force for `home` without handing it out. The bucket
 *  writer mixes it into its change test: the digest alone says the rows did not
 *  change, not that they would seal the same way under the key on disk now. */
export const sealKeyFingerprint = (home: string): string => {
  try {
    const key = keyFor(home, false)
    return key ? subKey(key, "id").subarray(0, 8).toString("hex") : "none"
  } catch {
    return "unreadable"
  }
}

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
