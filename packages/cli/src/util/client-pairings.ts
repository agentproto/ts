/**
 * Client-side pairing store — the paired-daemon half of `agentproto pair`.
 *
 * `~/.agentproto/pair-credentials.json` (mode 0600). Kept as a dedicated file
 * rather than folded into `credentials.json` (whose shape is strictly
 * host→bearer, `credentials.ts`): a pairing credential is a different beast —
 * daemon fingerprint, pinned static keys, rendezvous URL, and the long-term
 * `pairRoot` secret from which reconnect routing tokens derive. Same on-disk
 * conventions as `credentials.ts` (atomic 0600 write, empty-file unlink,
 * `$AGENTPROTO_HOME` override), so it reads as a sibling of the auth store.
 *
 * DESIGN §4 names `credentials.json`; we split it out to avoid entangling the
 * auth-token store's shape/validation with pairing records — a deliberate,
 * documented deviation. `pair ls` reads this file when no daemon is reachable.
 *
 * File `version` 2 = pairings made under pair/v2 (route/auth split). A version-1
 * file still loads, every record flagged `legacy`: listed, but `openPairChannel`
 * refuses it with the re-pair instruction instead of dialing. A fresh `pair
 * accept` against the same daemon replaces the legacy record (same fingerprint).
 */

import { readHostsSnapshot } from "@agentproto/runtime"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { mkdir, readFile, writeFile, chmod, unlink } from "node:fs/promises"
import { join, dirname } from "node:path"

export interface ClientPairing {
  /** Daemon identity fingerprint (32 hex) — the pin. */
  fingerprint: string
  /** Confirmation code derived from the client key used to accept the offer. */
  code?: string
  /** Human label the user gave this pairing (defaults to the daemon fingerprint). */
  name: string
  /** Daemon static X25519 public key (base64 SPKI DER) — pinned; used to re-seal
   *  on reconnect + as the ECDH input. */
  daemonX25519Pub: string
  /** Daemon static Ed25519 public key (base64 SPKI DER) — pinned; verifies the
   *  daemon's transcript signature on every (re)connect. */
  daemonEd25519Pub: string
  /** Rendezvous endpoint to reconnect through. */
  rendezvousUrl: string
  /** Long-term shared secret (base64) — derives the epoch routing tokens. */
  pairRoot: string
  /** ISO-8601 when this pairing was first accepted. */
  createdAt: string
  /** ISO-8601 of the most recent (re)connect. */
  lastSeen: string
  /** Set on a pairing made under the retired pair/v1 protocol. Never dialed —
   *  re-pair with `agentproto pair offer` / `pair accept`. */
  legacy?: true
}

interface ClientPairingsFile {
  version: typeof FILE_VERSION
  pairings: ClientPairing[]
}

const FILE_VERSION = 2 as const
const LEGACY_FILE_VERSION = 1

export function clientPairingsPath(): string {
  const base = agentprotoHome()
  return join(base, "pair-credentials.json")
}

export async function loadClientPairings(): Promise<ClientPairingsFile> {
  const path = clientPairingsPath()
  try {
    const raw = await readFile(path, "utf8")
    const parsed = JSON.parse(raw) as { version?: unknown; pairings?: ClientPairing[] }
    if (parsed.version === LEGACY_FILE_VERSION && Array.isArray(parsed.pairings)) {
      return {
        version: FILE_VERSION,
        pairings: parsed.pairings.map(p => ({ ...p, legacy: true as const })),
      }
    }
    if (parsed.version !== FILE_VERSION || !Array.isArray(parsed.pairings)) {
      throw new Error(
        `${path}: unexpected shape (version ${parsed.version}). ` +
          `Move it aside and re-run \`agentproto pair accept\`.`,
      )
    }
    return parsed as ClientPairingsFile
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: FILE_VERSION, pairings: [] }
    }
    throw err
  }
}

async function saveClientPairings(file: ClientPairingsFile): Promise<void> {
  const path = clientPairingsPath()
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(file, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  await chmod(path, 0o600).catch(() => {
    // Windows / some mounts ignore chmod; the profile dir is already private.
  })
}

/** Insert or replace a pairing (keyed by fingerprint). */
export async function upsertClientPairing(pairing: ClientPairing): Promise<void> {
  const file = await loadClientPairings()
  const idx = file.pairings.findIndex(p => p.fingerprint === pairing.fingerprint)
  if (idx >= 0) file.pairings[idx] = pairing
  else file.pairings.push(pairing)
  await saveClientPairings(file)
}

/** Resolve a pairing by fingerprint or name. */
export async function findClientPairing(
  idOrName: string,
): Promise<ClientPairing | undefined> {
  const file = await loadClientPairings()
  return (
    file.pairings.find(p => p.fingerprint === idOrName) ??
    file.pairings.find(p => p.name === idOrName)
  )
}

/**
 * A host registered with `devices add` (`hosts.json`), viewed as a client
 * pairing. Both are the client half of the same pair/v2 handshake, so one
 * accepted `--host` offer is enough to connect. Read-only and in memory: the
 * pair root stays in `hosts.json` only.
 */
export async function findHostPairing(
  idOrName: string,
): Promise<ClientPairing | undefined> {
  // Ended joined hosts are gone; `devices list` hides them too.
  const hosts = (await readHostsSnapshot()).filter(h => !h.ended)
  const host =
    hosts.find(h => h.fingerprint === idOrName) ?? hosts.find(h => h.name === idOrName)
  if (!host) return undefined
  return {
    fingerprint: host.fingerprint,
    name: host.name,
    daemonX25519Pub: host.daemonX25519Pub,
    daemonEd25519Pub: host.daemonEd25519Pub,
    rendezvousUrl: host.rendezvousUrl,
    pairRoot: host.pairRoot,
    createdAt: host.createdAt,
    lastSeen: host.lastSeen,
    ...(host.legacy ? { legacy: true as const } : {}),
  }
}

/** Remove a pairing by fingerprint or name. Returns the removed record. */
export async function removeClientPairing(
  idOrName: string,
): Promise<ClientPairing | null> {
  const file = await loadClientPairings()
  const idx = file.pairings.findIndex(p => p.fingerprint === idOrName || p.name === idOrName)
  if (idx < 0) return null
  const [removed] = file.pairings.splice(idx, 1)
  if (file.pairings.length === 0) {
    await unlink(clientPairingsPath()).catch(() => {})
  } else {
    await saveClientPairings(file)
  }
  return removed ?? null
}
