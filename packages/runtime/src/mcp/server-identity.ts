/**
 * `server.identity`: the fingerprint of the connection an imported MCP server resolves to.
 *
 * It says which server a call reaches — for a stdio server the command, its arguments in order, the folder it runs
 * in and its environment; for an http or sse server the whole address and its headers — and never how that server is
 * called: an alias and an import id are not part of it.
 *
 * The value is an HMAC-SHA-256 under a random key of this installation, written `hmac-sha256:`, the key it was
 * computed under and the digest, so it cannot be recomputed from a guess: a weak secret that slipped into an argument
 * or a variable cannot be recovered by hashing candidates. The key is created once, atomically, in a `0600` file,
 * never returned, and kept across restarts; a key that cannot be read, is damaged or is readable by others leaves
 * every identity unknown rather than starting a new one in silence.
 *
 * The value of a variable, an argument or a header is part of the fingerprint, whatever its name, and it enters under
 * that key: it is never shown, logged or returned, and a value that hides a credential in a form the listing redacts
 * leaves the identity unknown rather than hashed. A value held by a `secretRefs` entry enters as the reference itself,
 * never as the secret it names, so rotating a secret changes nothing and changing the reference does. The answer is
 * therefore the same with and without the keychain: one is computed before a decision, where no secret is read, the
 * other on the connection that is then opened, where it is.
 *
 * Anything that cannot be read — a `live` source that is gone or unreadable, a connection that no longer matches the
 * one its secrets were imported for, a key that is missing or damaged — answers `undefined`. An unknown identity,
 * never a fallback to the stored snapshot and never a default value.
 *
 * The key is named in the value, so a rule written under a key that has since been replaced by another reads unknown
 * instead of simply different: the condition is then re-asked rather than quietly inverted.
 */

import { createHash, createHmac, randomBytes } from "node:crypto"
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs"
import { dirname, resolve as resolvePath } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import { maskSecrets } from "../approvals/mask-secrets.js"
import { canonicalJson, type McpConnectionConfig } from "./client-pool.js"
import { discoverMcps, type DiscoveredMcp } from "./discovery.js"
import { redactArgs, redactImportedMcp, redactUrl } from "./discovery/redact.js"
import { resolveImportConnection, type ResolvedImportConnection } from "./import-resolve.js"
import type { ImportedMcpEntry, ImportedMcpSecretRefs } from "./imports.js"
import { isLoaderEnv } from "./loader-env.js"
import { urlHoldsSecret } from "./secret-detection.js"

/** The version of the shape that is hashed: changing what enters the fingerprint changes this number. */
const IDENTITY_VERSION = 2
/** The algorithm, the key it was computed under, then the digest: a keyed value, never a plain hash. */
export const IDENTITY_PREFIX = "hmac-sha256:"
const KEY_FILE = "server-identity.key"
const KEY_BYTES = 32
const KEY_TEXT = /^[0-9a-f]{64}$/
/** What a key id is worth, in hex digits: enough to tell two keys apart, and nothing of the key itself. */
const KEY_ID_DIGITS = 16
/** The bits a key file may not share with the group or with other accounts. */
const SHARED_BITS = 0o077

/** What of an entry the fingerprint reads besides its connection: which variables and headers a secret ref fills. */
type RefEntry = Pick<ImportedMcpEntry, "secretRefs">

/** One value of the fingerprint: what it is, the reference that fills it, or nothing readable. */
type Held = string | { ref: string } | null

/** The key file of this installation: one per daemon home, so a test or a second install has its own. */
export const identityKeyPath = (): string => resolvePath(agentprotoHome(), KEY_FILE)

/** The key's own name, derived from it: a value says which key it came from without saying anything of the key. */
const keyIdOf = (key: Buffer): string => createHash("sha256").update(key).digest("hex").slice(0, KEY_ID_DIGITS)

/** Read once per key file, so every value of one installation is computed under the same key. */
let cached: { path: string; key: Buffer | undefined } | undefined

/**
 * The key at `path` when it is whole, in a file only its owner reads, and of the expected shape. A file that is
 * readable by others is not used: another account could have read it, so it names nothing any more.
 */
function readKeyFile(path: string): Buffer | undefined {
  try {
    if ((statSync(path).mode & SHARED_BITS) !== 0) return undefined
    const text = readFileSync(path, "utf8").trim()
    return KEY_TEXT.test(text) ? Buffer.from(text, "hex") : undefined
  } catch {
    return undefined
  }
}

/** Whether anything at all is at `path`, a broken link included: what is there is never replaced in silence. */
function present(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // Never written, or already gone: nothing to undo.
  }
}

/**
 * Create the key: a complete file of its own, published by one `link` under the name every reader looks for. A
 * process that loses the race never sees a half-written key, and reads the winner's whole one.
 */
function createKey(path: string): Buffer | undefined {
  const temp = `${path}.${process.pid}-${randomBytes(6).toString("hex")}.new`
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const fd = openSync(temp, "wx", 0o600)
    try {
      writeSync(fd, randomBytes(KEY_BYTES).toString("hex"))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    removeQuietly(temp)
    return undefined
  }
  try {
    linkSync(temp, path)
  } catch (err) {
    removeQuietly(temp)
    // Another process published its key first: its file is whole, and it is the one this installation keeps.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return undefined
  }
  removeQuietly(temp)
  return readKeyFile(path)
}

/** A key file that is there but unreadable, damaged or shared names no server: never a new key in its place. */
function readKey(path: string): Buffer | undefined {
  const key = readKeyFile(path)
  if (key !== undefined) return key
  if (present(path)) return undefined
  return createKey(path)
}

/** The key of this installation, or `undefined` when it cannot be read (and so, for every value, unknown). */
function identityKey(): Buffer | undefined {
  const path = identityKeyPath()
  if (cached?.path === path) return cached.key
  const key = readKey(path)
  cached = { path, key }
  return key
}

/** The one serialisation shared with `mcpConfigKey`, under this installation's key, the key's own id in front. */
function digest(value: unknown): string | undefined {
  const key = identityKey()
  if (key === undefined) return undefined
  const mac = createHmac("sha256", key).update(canonicalJson(value)).digest("hex")
  return `${IDENTITY_PREFIX}${keyIdOf(key)}:${mac}`
}

/**
 * A mark that changes with a hidden value, for an approval card: keyed with this installation's key, since a bare hash
 * of a short value can be found by trying them all. `undefined` when the key cannot be read.
 */
export function hiddenValueMark(value: string): string | undefined {
  const key = identityKey()
  return key === undefined ? undefined : createHmac("sha256", key).update("hidden-value\n").update(value).digest("hex").slice(0, 32)
}

/** A value that hides a credential: it never enters the fingerprint, and makes it unknown. */
const hidesCredential = (text: string): boolean => maskSecrets(text) !== text

/** An address the listing would redact (a password, a secret query parameter) says nothing here either. */
const redactedAddress = (value: string): boolean => /^[a-zA-Z][\w+.-]*:\/\//.test(value) && redactUrl(value) !== value

/**
 * The environment as the fingerprint keeps it: each name with its value, which then enters the digest under this
 * installation's key and is never shown. A variable a `secretRefs` entry fills enters as the reference itself. A value
 * that hides a credential, and a variable that changes what runs without a value this side of the keychain can read,
 * make the whole identity unknown.
 */
function environmentOf(
  env: Record<string, string> | undefined,
  refs: ImportedMcpSecretRefs | undefined,
): Record<string, Held> | undefined {
  const held = refs?.env ?? {}
  const out: Record<string, Held> = {}
  for (const name of [...new Set([...Object.keys(env ?? {}), ...Object.keys(held)])].sort()) {
    const reference = held[name]
    const value = env?.[name]
    if (isLoaderEnv(name) && (reference !== undefined || value === undefined || hidesCredential(value))) return undefined
    if (reference !== undefined) {
      out[name] = { ref: reference }
      continue
    }
    if (value === undefined) {
      out[name] = null
      continue
    }
    if (hidesCredential(value) || redactedAddress(value)) return undefined
    out[name] = value
  }
  return out
}

/**
 * The headers as the fingerprint keeps it: each name with its value — two servers behind one gateway may differ only
 * there, whatever the name — and the reference alone of the ones a ref fills.
 */
function headersOf(
  headers: Record<string, string> | undefined,
  refs: ImportedMcpSecretRefs | undefined,
): Record<string, Held> | undefined {
  const held = new Map(Object.entries(refs?.headers ?? {}).map(([name, reference]) => [name.toLowerCase(), reference]))
  const values = new Map<string, string>()
  for (const [name, value] of Object.entries(headers ?? {})) values.set(name.toLowerCase(), value)
  const out: Record<string, Held> = {}
  for (const name of [...new Set([...values.keys(), ...held.keys()])].sort()) {
    const reference = held.get(name)
    if (reference !== undefined) {
      out[name] = { ref: reference }
      continue
    }
    const value = values.get(name)
    if (value === undefined) {
      out[name] = null
      continue
    }
    if (hidesCredential(value)) return undefined
    out[name] = value
  }
  return out
}

/**
 * The fingerprint of one resolved connection, or `undefined` when it cannot be named: a command, an argument, an
 * address or a header that hides a credential is never hashed, and a malformed address names nothing.
 */
export function serverIdentity(config: McpConnectionConfig, entry?: RefEntry): string | undefined {
  if (config.type === "stdio") {
    const env = environmentOf(config.env, entry?.secretRefs)
    if (env === undefined) return undefined
    const command = config.command
    const args = config.args ?? []
    if (command === undefined || hidesCredential(command)) return undefined
    // The listing redacts an argument that carries a credential: what it hides is not knowable here either.
    if (redactArgs(args).some((arg, i) => arg !== args[i])) return undefined
    if (config.cwd !== undefined && hidesCredential(config.cwd)) return undefined
    return digest({
      v: IDENTITY_VERSION,
      type: "stdio",
      command,
      args,
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      env,
    })
  }
  const url = config.url
  if (url === undefined) return undefined
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  // The address is kept whole, path and query included — two servers of one host are two servers — and one the
  // listing would redact is not known at all.
  if (redactUrl(url) !== url || urlHoldsSecret(parsed)) return undefined
  const headers = headersOf(config.headers, entry?.secretRefs)
  if (headers === undefined) return undefined
  return digest({ v: IDENTITY_VERSION, type: config.type, url, headers })
}

/**
 * The identity a resolution carries. A source that could not be read, or an upstream that changed under the secrets
 * imported for it, says nothing; a secret that could not be read does not, since it enters the fingerprint by its name.
 */
export function identityOf(
  resolved: ResolvedImportConnection,
  entry?: RefEntry,
): string | undefined {
  if (resolved.stale !== undefined && resolved.stale.reason.split("; ").some(part => !part.startsWith("secret-unresolved:"))) {
    return undefined
  }
  return serverIdentity(resolved.config, entry)
}

export interface IdentityOptions {
  /** One discovery pass shared by many entries (a listing). */
  discover?: () => Promise<DiscoveredMcp[]>
}

/** The identity of the connection an import resolves to now, resolved without the keychain. */
export async function importIdentity(entry: ImportedMcpEntry, opts: IdentityOptions = {}): Promise<string | undefined> {
  let resolved: ResolvedImportConnection
  try {
    resolved = await resolveImportConnection(entry, undefined, opts.discover === undefined ? {} : { discover: opts.discover })
  } catch {
    return undefined
  }
  return identityOf(resolved, entry)
}

/** An import as a read-only answer shows it: the redacted entry, plus `serverIdentity` when it is known. */
export type ListedImport<T> = T & { serverIdentity?: string }

/**
 * The imports a listing answers with. The identity is computed from the entry itself, before it is redacted, and is
 * never written back to `imported-mcps.json`: the store stays as the person left it.
 */
export async function listedImports<T extends ImportedMcpEntry>(entries: readonly T[]): Promise<Array<ListedImport<T>>> {
  let scan: Promise<DiscoveredMcp[]> | undefined
  const discover = (): Promise<DiscoveredMcp[]> => (scan ??= discoverMcps())
  return Promise.all(entries.map(async entry => {
    const identity = await importIdentity(entry, { discover })
    return { ...redactImportedMcp(entry), ...(identity !== undefined ? { serverIdentity: identity } : {}) }
  }))
}
