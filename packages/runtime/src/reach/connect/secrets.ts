/**
 * Token storage for REACH connections.
 *
 * Secrets go through the existing auth token store (`@agentproto/auth`), so
 * macOS uses the login Keychain, Windows DPAPI and Linux libsecret, with the
 * documented 0600 file fallback when no Secret Service answers. The backend is
 * reported as it really is (the Linux file fallback is unencrypted) and an
 * unsupported platform is refused, never silently downgraded. A missing or
 * unreadable value for a recorded connection is `secret_unreadable`.
 */

import {
  activeSecretBackend,
  deleteKeychainToken,
  readKeychainToken,
  writeKeychainToken,
  type SecretBackendInfo,
} from "@agentproto/auth"

export const REACH_SECRET_SERVICE = "agentproto-reach"

export interface ReachSecretRef {
  service: string
  account: string
}

export type ReachSecretReadResult =
  | { ok: true; value: string }
  | { ok: false; error: "secret_unreadable" | "storage_unsupported" }

export interface ReachSecretStore {
  backend(): Promise<SecretBackendInfo>
  write(ref: ReachSecretRef, value: string): Promise<void>
  read(ref: ReachSecretRef): Promise<ReachSecretReadResult>
  delete(ref: ReachSecretRef): Promise<void>
}

export function reachSecretRef(kind: string, botId: string): ReachSecretRef {
  return { service: REACH_SECRET_SERVICE, account: `${kind}:${botId}` }
}

export function createKeychainReachSecretStore(): ReachSecretStore {
  return {
    backend: () => activeSecretBackend(),
    async write(ref, value) {
      const backend = await activeSecretBackend()
      if (backend.id === "unsupported") throw new Error("storage_unsupported")
      await writeKeychainToken(ref.service, ref.account, value)
    },
    async read(ref) {
      const backend = await activeSecretBackend()
      if (backend.id === "unsupported") return { ok: false, error: "storage_unsupported" }
      try {
        const value = await readKeychainToken(ref.service, ref.account)
        if (typeof value === "string" && value !== "") return { ok: true, value }
      } catch {
        // fall through: a recorded secret that cannot be read is reported as such
      }
      return { ok: false, error: "secret_unreadable" }
    },
    async delete(ref) {
      const backend = await activeSecretBackend()
      if (backend.id === "unsupported") return
      await deleteKeychainToken(ref.service, ref.account)
    },
  }
}
