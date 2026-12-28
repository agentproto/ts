/**
 * Token storage for REACH connections.
 *
 * Secrets go through the existing auth token store (`@agentproto/auth`), so
 * macOS uses the login Keychain, Windows DPAPI and Linux libsecret, with the
 * documented 0600 file fallback when no Secret Service answers. The backend is
 * reported as it really is (the Linux file fallback is unencrypted) and an
 * unsupported platform is refused, never silently downgraded.
 *
 * A write names the backend chosen and announced for the pairing session: if
 * the active backend changed since then, `StorageChangedError` is thrown
 * before any write (never a silent fallback to the plaintext file). Reads and
 * deletes target the recorded backend explicitly; a delete resolves only when
 * that backend confirms the secret is deleted or absent.
 */

import {
  activeSecretBackend,
  deleteKeychainToken,
  deleteLinuxToken,
  readKeychainToken,
  readLinuxToken,
  writeKeychainToken,
  writeLinuxToken,
  type SecretBackendInfo,
} from "@agentproto/auth"

export const REACH_SECRET_SERVICE = "agentproto-reach"
const KEYCHAIN_TIMEOUT_MS = 15_000

export interface ReachSecretRef {
  service: string
  account: string
}

export type ReachSecretReadResult =
  | { ok: true; value: string }
  | { ok: false; error: "secret_unreadable" | "storage_unsupported" }

export interface ReachSecretWriteOptions {
  backendId: string
  signal?: AbortSignal
}
export interface ReachSecretReadOptions {
  backendId?: string
  signal?: AbortSignal
}
export interface ReachSecretDeleteOptions {
  signal?: AbortSignal
}

export class StorageChangedError extends Error {
  readonly code = "storage_changed" as const
  constructor(readonly expected: string, readonly actual: string) {
    super(`secret storage changed from ${expected} to ${actual}`)
    this.name = "StorageChangedError"
  }
}

export interface ReachSecretStore {
  backend(): Promise<SecretBackendInfo>
  /** Resolves only when the value is stored in the expected backend. Throws
   *  `StorageChangedError` if the active backend changed before the write. */
  write(ref: ReachSecretRef, value: string, opts: ReachSecretWriteOptions): Promise<void>
  read(ref: ReachSecretRef, opts?: ReachSecretReadOptions): Promise<ReachSecretReadResult>
  /** Resolves only when the recorded backend confirms the secret deleted or
   *  absent; throws otherwise so a pending staging entry is kept and retried. */
  delete(ref: ReachSecretRef, backendId: string, opts?: ReachSecretDeleteOptions): Promise<void>
}

export function reachSecretRef(kind: string, botId: string): ReachSecretRef {
  return { service: REACH_SECRET_SERVICE, account: `${kind}:${botId}` }
}

export function createKeychainReachSecretStore(): ReachSecretStore {
  const callOptions = (signal?: AbortSignal) => ({
    timeoutMs: KEYCHAIN_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  })
  return {
    backend: () => activeSecretBackend(),
    async write(ref, value, opts) {
      const current = await activeSecretBackend()
      if (current.id === "unsupported") throw new Error("storage_unsupported")
      if (current.id !== opts.backendId) throw new StorageChangedError(opts.backendId, current.id)
      const call = callOptions(opts.signal)
      switch (opts.backendId) {
        case "linux-libsecret":
          await writeLinuxToken(ref.service, ref.account, value, { backend: "libsecret", ...call })
          return
        case "linux-file":
          await writeLinuxToken(ref.service, ref.account, value, { backend: "file", ...call })
          return
        case "macos-keychain":
          if (process.platform !== "darwin") throw new StorageChangedError(opts.backendId, "unsupported")
          // A Reach bot token must never fall back to a command argument: on
          // macOS a value that does not fit the stdin line is refused.
          await writeKeychainToken(ref.service, ref.account, value, {
            allowArgumentFallback: false,
            ...call,
          })
          return
        case "windows-dpapi":
          if (process.platform !== "win32") throw new StorageChangedError(opts.backendId, "unsupported")
          await writeKeychainToken(ref.service, ref.account, value, call)
          return
        default:
          throw new Error("storage_unsupported")
      }
    },
    async read(ref, opts = {}) {
      let backendId = opts.backendId
      if (backendId === undefined) {
        const active = await activeSecretBackend()
        if (active.id === "unsupported") return { ok: false, error: "storage_unsupported" }
        backendId = active.id
      }
      const call = opts.signal ? { signal: opts.signal } : {}
      try {
        let value: string | undefined
        switch (backendId) {
          case "linux-libsecret":
            value = await readLinuxToken(ref.service, ref.account, { backend: "libsecret", ...call })
            break
          case "linux-file":
            value = await readLinuxToken(ref.service, ref.account, { backend: "file", ...call })
            break
          case "macos-keychain":
            if (process.platform !== "darwin") return { ok: false, error: "secret_unreadable" }
            value = await readKeychainToken(ref.service, ref.account, call)
            break
          case "windows-dpapi":
            if (process.platform !== "win32") return { ok: false, error: "secret_unreadable" }
            value = await readKeychainToken(ref.service, ref.account, call)
            break
          default:
            return { ok: false, error: backendId === "unsupported" ? "storage_unsupported" : "secret_unreadable" }
        }
        if (typeof value === "string" && value !== "") return { ok: true, value }
      } catch {
        // fall through: a recorded secret that cannot be read is reported as such
      }
      return { ok: false, error: "secret_unreadable" }
    },
    async delete(ref, backendId, opts = {}) {
      const call = callOptions(opts.signal)
      switch (backendId) {
        case "linux-libsecret":
          await deleteLinuxToken(ref.service, ref.account, { backend: "libsecret", ...call })
          return
        case "linux-file":
          await deleteLinuxToken(ref.service, ref.account, { backend: "file", ...call })
          return
        case "macos-keychain":
          if (process.platform !== "darwin") throw new Error("storage_unsupported")
          await deleteKeychainToken(ref.service, ref.account, call)
          return
        case "windows-dpapi":
          if (process.platform !== "win32") throw new Error("storage_unsupported")
          await deleteKeychainToken(ref.service, ref.account, call)
          return
        default:
          throw new Error("storage_unsupported")
      }
    },
  }
}
