/**
 * Keychain helpers — read/write a token in the platform key store.
 *
 * Platform switch:
 * - macOS → the `security` CLI.
 * - Windows → a DPAPI-protected file per slot (`win-token-store.ts`, .NET
 *   `ProtectedData` at `CurrentUser` scope via PowerShell; per-user
 *   encryption, no PowerShell `Get-StoredCredential` module needed).
 * - Linux → libsecret via `secret-tool` when a Secret Service is reachable,
 *   else a 0600 file under `~/.agentproto/keychain-file/`
 *   (`linux-token-store.ts`).
 */

import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { scopedService } from "./home-scope.js"

import {
  deleteLinuxToken,
  hasLinuxSharedOnly,
  hasLinuxToken,
  readLinuxToken,
  writeLinuxToken,
} from "./linux-token-store.js"
import {
  deleteDpapiToken,
  hasDpapiToken,
  readDpapiToken,
  writeDpapiToken,
} from "./win-token-store.js"

const exec = promisify(execFile)

/**
 * Guard the macOS backend. Without this, `readKeychainToken` would swallow
 * the missing-`security` error and return undefined on an unsupported platform
 * — making a stored credential look absent and re-prompting on every run —
 * while `writeKeychainToken` would throw an opaque ENOENT. Fail loudly and
 * clearly instead. Reached only on a platform the switch above doesn't cover.
 */
function assertKeychainSupported(): void {
  if (process.platform !== "darwin") {
    throw new Error(
      `@agentproto/auth token-store: no Keychain backend on this platform ` +
        `("${process.platform}"). Supported: macOS (security), Windows (DPAPI), Linux (libsecret / file).`,
    )
  }
}

/** Substitute `{server}` template in a tokenStore account spec. */
export function resolveAccount(
  account: string | undefined,
  server: string,
): string {
  if (!account) return server
  return account.replace("{server}", server)
}

export interface KeychainCallOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** Read and existence checks only. In a home other than the default one, also
   *  look in the shared slot when the home's own slot is empty. Off by default:
   *  a read must agree with what a write or delete in this home would touch. */
  sharedFallback?: boolean
}

const DEFAULT_KEYCHAIN_TIMEOUT_MS = 15_000

function execOptions(opts?: KeychainCallOptions): { timeout: number; signal?: AbortSignal } {
  return {
    timeout: opts?.timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS,
    ...(opts?.signal ? { signal: opts.signal } : {}),
  }
}

/** Read a token from the platform key store. Returns undefined if not found. */
export async function readKeychainToken(
  service: string,
  account: string,
  opts?: KeychainCallOptions,
): Promise<string | undefined> {
  if (process.platform === "win32") return readDpapiToken(service, account)
  if (process.platform === "linux") {
    return readLinuxToken(service, account, {
      ...(opts?.sharedFallback ? { sharedFallback: true } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    })
  }
  assertKeychainSupported()
  const own = scopedService(service)
  // With `sharedFallback` (profile resolution), a non-default home also reads
  // the shared slot, so a profile that records one keeps resolving. Every write
  // and delete stays in `own`. Only a confirmed absence leads there: a home's
  // own slot that cannot be read must never hand back another home's key.
  const falls = own !== service && opts?.sharedFallback === true
  const found = await readMacToken(own, account, opts, falls)
  return found !== undefined || !falls ? found : readMacToken(service, account, opts)
}

async function readMacToken(service: string, account: string, opts?: KeychainCallOptions, strict = false): Promise<string | undefined> {
  try {
    const { stdout } = await exec(
      "security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      execOptions(opts),
    )
    const t = stdout.replace(/\n$/, "")
    return t || undefined
  } catch (err) {
    const { code, stderr } = err as { code?: number | string; stderr?: string }
    // 44 is errSecItemNotFound: a confirmed absence. Anything else (timeout,
    // access refused, locked keychain) says nothing about the slot.
    if (strict && code !== 44) {
      throw new Error(`agentproto auth: cannot read this home's own entry in the macOS Keychain, so the shared one was not used: ${String(stderr ?? "").trim() || `exit ${code ?? "unknown"}`}`)
    }
    return undefined
  }
}

/** Whether the shared (default-home) slot holds an entry this home's own slot
 *  does not: the state of a non-default home that used to read it. Existence
 *  only; the value is never read. Always false in the default home and on
 *  backends that are already per-directory. */
export async function hasSharedSlotOnly(service: string, account: string, opts?: KeychainCallOptions): Promise<boolean> {
  if (scopedService(service) === service) return false
  if (process.platform === "win32") return false
  if (process.platform === "linux") return hasLinuxSharedOnly(service, account, opts)
  assertKeychainSupported()
  return !(await hasMacToken(scopedService(service), account, opts)) && (await hasMacToken(service, account, opts))
}

/** Longest line `security -i` reads: its buffer is 4096 bytes, and the rest of a
 *  longer line would run as a command of its own. */
const SECURITY_LINE_MAX = 4094

/** The `security -i` command line that stores `token`, or undefined when it
 *  cannot be one: a name with a line break, or a line over the limit. */
export function securityAddLine(service: string, account: string, token: string): string | undefined {
  const quote = (s: string): string => `"${s.replace(/[\\"]/g, "\\$&")}"`
  const secret = /^[\x20-\x7e]*$/.test(token) ? `-w ${quote(token)}` : `-X ${Buffer.from(token, "utf8").toString("hex")}`
  const line = `add-generic-password -U -s ${quote(service)} -a ${quote(account)} -D "agentproto auth token" ${secret}`
  if (/[\n\r\0]/.test(line) || Buffer.byteLength(line) > SECURITY_LINE_MAX) return undefined
  return line
}

/** Run `security`, with `input` on its stdin. A failure never repeats the
 *  arguments: `execFile` puts the whole command line in its message. With `-i`,
 *  `security` exits with the status of the last command it read
 *  (`real-key-store.test.ts` checks it on macOS). */
export function runSecurityWrite(
  args: string[],
  input?: string,
  opts?: KeychainCallOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile("security", args, execOptions(opts), (err, _stdout, stderr) => {
      if (!err) return resolve()
      const detail = String(stderr ?? "").trim() || `exit ${err.code ?? "unknown"}`
      reject(new Error(`agentproto auth: cannot write to the macOS Keychain: ${detail}`))
    })
    if (input === undefined) return
    child.stdin?.on("error", () => {}) // an early exit is reported by the callback
    child.stdin?.end(input)
  })
}

/** Read the entry back and fail unless it holds `token`: a second check, for
 *  callers that never look again, that does not rely on the exit status. `-w`
 *  prints a value that is not printable ASCII as hex. */
export async function assertKeychainHolds(
  service: string,
  account: string,
  token: string,
  opts?: KeychainCallOptions,
): Promise<void> {
  let held: string | undefined
  try {
    held = (
      await exec(
        "security",
        ["find-generic-password", "-s", service, "-a", account, "-w"],
        execOptions(opts),
      )
    ).stdout.replace(/\n$/, "")
  } catch (err) {
    const { code, stderr } = err as { code?: number | string; stderr?: string }
    // 44 is errSecItemNotFound: nothing there. Anything else says nothing about the value.
    if (code !== 44) {
      const detail = String(stderr ?? "").trim() || `exit ${code ?? "unknown"}`
      throw new Error(`agentproto auth: the value was sent to the macOS Keychain but could not be read back to check it: ${detail}`)
    }
  }
  if (held === token || held?.toLowerCase() === Buffer.from(token, "utf8").toString("hex")) return
  throw new Error("agentproto auth: the macOS Keychain did not keep the value that was written")
}

export interface WriteKeychainTokenOptions extends KeychainCallOptions {
  /** Default true. On macOS, a value that does not fit `security -i` stdin
   *  falls back to an argument; false refuses that write instead. */
  allowArgumentFallback?: boolean
}

/** Write a token to the platform key store (upsert). On macOS it goes to
 *  `security` on stdin, so it stays out of the process list; one too long for
 *  that (about 4,000 characters) still goes as an argument unless
 *  `allowArgumentFallback` is false, in which case the write is refused.
 *  Throws unless the entry then holds the token. */
export async function writeKeychainToken(
  service: string,
  account: string,
  token: string,
  opts: WriteKeychainTokenOptions = {},
): Promise<void> {
  if (process.platform === "win32") return writeDpapiToken(service, account, token)
  if (process.platform === "linux") {
    return writeLinuxToken(service, account, token, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    })
  }
  assertKeychainSupported()
  service = scopedService(service)
  const line = securityAddLine(service, account, token)
  if (line === undefined && opts.allowArgumentFallback === false) {
    throw new Error("agentproto auth: the credential cannot be passed to the macOS Keychain on stdin; refusing to put it in a command argument")
  }
  if (line !== undefined) await runSecurityWrite(["-i"], `${line}\n`, opts)
  else await runSecurityWrite(["add-generic-password", "-U", "-s", service, "-a", account, "-w", token, "-D", "agentproto auth token"], undefined, opts)
  await assertKeychainHolds(service, account, token, opts)
}

/** Whether an entry exists, without reading its value. Unlike
 *  `readKeychainToken`, a key store that cannot answer throws: it must not pass
 *  for an empty slot. */
export async function hasKeychainToken(
  service: string,
  account: string,
  opts?: KeychainCallOptions,
): Promise<boolean> {
  if (process.platform === "win32") return hasDpapiToken(service, account)
  if (process.platform === "linux") {
    return hasLinuxToken(service, account, {
      ...(opts?.sharedFallback ? { sharedFallback: true } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    })
  }
  assertKeychainSupported()
  const own = scopedService(service)
  if (await hasMacToken(own, account, opts)) return true
  return own === service || !opts?.sharedFallback ? false : hasMacToken(service, account, opts)
}

async function hasMacToken(service: string, account: string, opts?: KeychainCallOptions): Promise<boolean> {
  try {
    await exec("security", ["find-generic-password", "-s", service, "-a", account], execOptions(opts))
    return true
  } catch (err) {
    const { code, stderr } = err as { code?: number | string; stderr?: string }
    if (code === 44) return false // errSecItemNotFound
    throw new Error(`agentproto auth: cannot query the macOS Keychain: ${String(stderr ?? "").trim() || `exit ${code ?? "unknown"}`}`)
  }
}

/** Remove a token from the platform key store. Returns true if an entry was deleted,
 *  false when none existed (a delete of an absent entry is not an error —
 *  the desired end state, "no credential at this slot", already holds). */
export async function deleteKeychainToken(
  service: string,
  account: string,
  opts?: KeychainCallOptions,
): Promise<boolean> {
  if (process.platform === "win32") return deleteDpapiToken(service, account)
  if (process.platform === "linux") {
    return deleteLinuxToken(service, account, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    })
  }
  assertKeychainSupported()
  service = scopedService(service)
  try {
    await exec(
      "security",
      ["delete-generic-password", "-s", service, "-a", account],
      execOptions(opts),
    )
    return true
  } catch (err) {
    const { code, stderr } = err as { code?: number | string; stderr?: string }
    if (code === 44) return false // errSecItemNotFound
    // Anything else (locked, refused) left the entry in place: say so.
    throw new Error(`agentproto auth: cannot delete from the macOS Keychain: ${String(stderr ?? "").trim() || `exit ${code ?? "unknown"}`}`)
  }
}
