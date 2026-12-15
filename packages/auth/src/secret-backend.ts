/**
 * Which credential backend this host actually uses, for `agentproto doctor`
 * (and any caller that wants to explain where a secret will land). Pure
 * platform switch over the same backends `token-store.ts` dispatches to.
 *
 * - macOS → the `security` CLI (the login Keychain).
 * - Windows → a DPAPI-protected file (`win-token-store.ts`).
 * - Linux → libsecret when a Secret Service answers, else the 0600 file
 *   fallback (`linux-token-store.ts`).
 * - Anything else → `unsupported`.
 *
 * Never touches a secret: it only names the backend.
 */

import { detectLinuxSecretBackend } from "./linux-token-store.js"

export interface SecretBackendInfo {
  /** Machine id: `macos-keychain` | `windows-dpapi` | `linux-libsecret` |
   *  `linux-file` | `unsupported`. */
  id: string
  /** One human line, safe to print. */
  label: string
  /** True when the OS provides encryption at rest (the file fallback is the
   *  one backend that doesn't). */
  osEncrypted: boolean
}

export async function activeSecretBackend(
  platform: NodeJS.Platform = process.platform,
): Promise<SecretBackendInfo> {
  if (platform === "darwin") {
    return { id: "macos-keychain", label: "macOS Keychain (security)", osEncrypted: true }
  }
  if (platform === "win32") {
    return { id: "windows-dpapi", label: "Windows DPAPI (per-user)", osEncrypted: true }
  }
  if (platform === "linux") {
    const backend = await detectLinuxSecretBackend()
    return backend === "libsecret"
      ? { id: "linux-libsecret", label: "libsecret (Secret Service)", osEncrypted: true }
      : {
          id: "linux-file",
          label: "0600 file under ~/.agentproto/keychain-file (no OS-level encryption)",
          osEncrypted: false,
        }
  }
  return { id: "unsupported", label: `no secret backend on ${platform}`, osEncrypted: false }
}
