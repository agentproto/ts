/**
 * KeychainStore — `CredentialStore` backed by the platform Keychain.
 *
 * Wraps the low-level `token-store.ts` helpers (macOS `security` CLI; a
 * DPAPI-protected file per slot on Windows). The key store only holds one
 * opaque string per entry, so `kind`/`expiresAt`/`metadata` are packed
 * into a small JSON envelope that IS that string.
 *
 * Back-compat: an entry written before this store existed (or by any other
 * tool) is a bare token string, not an envelope. `read` falls back to
 * treating the whole string as the value with kind `"pat"` — the only flow
 * that pre-dates this store — rather than failing on non-JSON content.
 *
 * A linked ref (`linked-ref.ts`) names a key another tool owns: `read` resolves
 * it from that tool's own file, `write` refuses, `delete` leaves it alone.
 */

import { z } from "zod"
import {
  deleteKeychainToken,
  hasSharedSlotOnly,
  hasKeychainToken,
  readKeychainToken,
  writeKeychainToken,
} from "../token-store.js"
import { isLinkedCredentialRef, readLinkedCredential } from "./linked-ref.js"
import type { CredentialStore, StoreRef, StoredCredential } from "./types.js"

const KNOWN_KINDS = ["pat", "assertion", "oat", "daemon"] as const
type KnownKind = (typeof KNOWN_KINDS)[number]

const envelopeSchema = z.object({
  v: z.string(),
  // Accept legacy/foreign kind labels (e.g. "api-key" written by profile
  // provisioning) so the envelope still unwraps; unknown kinds normalize to
  // "pat" because the secret is a bearer-style token either way.
  k: z.string(),
  e: z.string().optional(),
  m: z.record(z.string(), z.unknown()).optional(),
})

function normalizeKind(k: string): KnownKind {
  if ((KNOWN_KINDS as readonly string[]).includes(k)) return k as KnownKind
  return "pat"
}

export class KeychainStore implements CredentialStore {
  /** `hermesHome` is where linked refs are resolved; default `hermesHomeDir()`. */
  constructor(private readonly opts: { hermesHome?: string } = {}) {}

  async read(ref: StoreRef): Promise<StoredCredential | undefined> {
    if (isLinkedCredentialRef(ref.path)) {
      const value = await readLinkedCredential(ref.path, this.opts.hermesHome)
      return value === undefined ? undefined : { value, kind: "pat" }
    }
    const account = ref.account ?? ref.path
    const raw = await (ref.sharedFallback ? readKeychainToken(ref.path, account, { sharedFallback: true }) : readKeychainToken(ref.path, account))
    if (raw === undefined) return undefined

    try {
      const parsed = JSON.parse(raw)
      // Only treat it as an envelope when it actually looks like one
      // (object with a string `v`). This keeps the bare-token fallback
      // below for pre-envelope values while still unwrapping envelopes
      // whose `k` is not in the historical set (e.g. {"v":"…","k":"api-key"}).
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as { v?: unknown }).v !== "string") {
        return { value: raw, kind: "pat" }
      }
      const envelope = envelopeSchema.parse(parsed)
      return {
        value: envelope.v,
        kind: normalizeKind(envelope.k),
        ...(envelope.e !== undefined ? { expiresAt: envelope.e } : {}),
        ...(envelope.m !== undefined ? { metadata: envelope.m } : {}),
      }
    } catch {
      return { value: raw, kind: "pat" }
    }
  }

  async has(ref: StoreRef): Promise<boolean> {
    if (isLinkedCredentialRef(ref.path)) return (await this.read(ref)) !== undefined
    const account = ref.account ?? ref.path
    return ref.sharedFallback ? hasKeychainToken(ref.path, account, { sharedFallback: true }) : hasKeychainToken(ref.path, account)
  }

  /** Whether this home has no entry at `ref` but the shared (default-home) slot
   *  does: a secret stored before homes had slots of their own. Existence only. */
  async heldOnlyInSharedSlot(ref: StoreRef): Promise<boolean> {
    if (isLinkedCredentialRef(ref.path)) return false
    return hasSharedSlotOnly(ref.path, ref.account ?? ref.path)
  }

  async write(ref: StoreRef, cred: StoredCredential): Promise<void> {
    if (isLinkedCredentialRef(ref.path)) {
      throw new Error(`"${ref.path}" links to a key owned by another tool; it cannot be written here`)
    }
    const account = ref.account ?? ref.path
    const envelope: z.infer<typeof envelopeSchema> = {
      v: cred.value,
      k: cred.kind,
      ...(cred.expiresAt !== undefined ? { e: cred.expiresAt } : {}),
      ...(cred.metadata !== undefined ? { m: cred.metadata } : {}),
    }
    // ASCII only: `security -w` prints anything else as hex, and a Windows
    // console re-encodes it, so the value would not come back as it went in.
    const ascii = JSON.stringify(envelope).replace(/[\u007f-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    await writeKeychainToken(ref.path, account, ascii)
  }

  async delete(ref: StoreRef): Promise<void> {
    if (isLinkedCredentialRef(ref.path)) return
    const account = ref.account ?? ref.path
    await deleteKeychainToken(ref.path, account)
  }
}
