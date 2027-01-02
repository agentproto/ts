/**
 * The open Telegram permission cards, on disk.
 *
 * A parked permission lives in memory only (`sessions.ts`'s
 * `pendingPermissions`), and so did its `permission-bridge.ts` card. After a
 * daemon restart, nothing could close a message whose request was gone: the
 * card kept its buttons and a tap only said the request was unavailable. This
 * file is the one thing that survives the process — the card bridge reads it at
 * `start()` (closing what no longer has a request, tracking again what still
 * does) and writes it whenever a card opens or closes.
 *
 * It is a convenience, never a source of truth: the pending-permissions inbox
 * decides, and a card naming a request the inbox does not list is closed. A
 * damaged file is treated as empty rather than trusted, so the worst case is
 * the behaviour before this file existed.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import type { PermissionCardStore, StoredPermissionCard } from "@agentproto/reach-telegram"

import { agentprotoHome } from "../agentproto-home.js"
import { ConfigLockError, withConfigLock } from "../config/config-lock.js"

export const PERMISSION_CARDS_FILE = "permission-telegram-cards.json"

export const permissionCardsPath = (home: string = agentprotoHome()): string => join(home, PERMISSION_CARDS_FILE)

function cardOf(value: unknown): StoredPermissionCard | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  const c = value as Record<string, unknown>
  if (typeof c.permissionId !== "string" || c.permissionId === "") return undefined
  if (typeof c.token !== "string" || c.token === "") return undefined
  if (typeof c.messageId !== "number" || !Number.isFinite(c.messageId)) return undefined
  if (typeof c.text !== "string" || c.text === "") return undefined
  return { permissionId: c.permissionId, token: c.token, messageId: c.messageId, text: c.text, ...(typeof c.scope === "string" ? { scope: c.scope } : {}) }
}

/**
 * The file-backed card store of the daemon. `path` is overridable so a gateway
 * that keeps its own state dir writes there instead of the daemon's home.
 */
/** How long one write waits for the store's lock, and how many times a busy store is tried again before the write is skipped. */
const CARD_LOCK_WAIT_MS = 2_000
const CARD_LOCK_TRIES = 3

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

export function filePermissionCardStore(path: string = permissionCardsPath()): PermissionCardStore {
  const read = async (): Promise<readonly StoredPermissionCard[]> => {
      let raw: string
      try {
        raw = readFileSync(path, "utf8")
      } catch {
        return []
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        const cards = (parsed as { cards?: unknown } | null)?.cards
        if (!Array.isArray(cards)) return []
        return cards.flatMap(entry => {
          const card = cardOf(entry)
          return card ? [card] : []
        })
      } catch {
        return []
      }
  }

  const write = (cards: readonly StoredPermissionCard[]): void => {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp.${process.pid}.${Date.now()}`
    writeFileSync(tmp, `${JSON.stringify({ version: 1, cards }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    })
    renameSync(tmp, path)
  }

  return {
    load: read,
    async save(cards) {
      write(cards)
    },
    /**
     * Read, compute and write under the store's own lock (`withConfigLock`, the family every other writer here uses), so two
     * bridges sharing this file cannot overwrite each other's cards. A lock that cannot be taken costs neither the cards
     * already on disk nor the bridge: the write is retried, then skipped and said out loud — the file keeps what it had, and
     * the running bridge is untouched.
     */
    async merge(compute) {
      for (let attempt = 1; attempt <= CARD_LOCK_TRIES; attempt++) {
        try {
          await withConfigLock(`${path}.lock`, async () => {
            write(compute(await read()))
          }, { waitMs: CARD_LOCK_WAIT_MS })
          return
        } catch (err) {
          if (!(err instanceof ConfigLockError)) throw err
          console.warn(
            `[permission-cards] the card store is busy (${err.reason}); the cards on disk are left as they are (attempt ${attempt} of ${CARD_LOCK_TRIES})`,
          )
          if (attempt < CARD_LOCK_TRIES) await sleep(50 * attempt)
        }
      }
      console.warn("[permission-cards] the card store stayed busy; this write is skipped and the cards on disk are unchanged")
    },
  }
}
