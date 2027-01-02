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

/** How long one write waits for the store's lock. A holder keeps it for one small read and write; the bridge closes cards one
 *  after the other behind this wait, and its sweep tries again, so it is short. */
const CARD_LOCK_WAIT_MS = 250

/**
 * The file-backed card store of the daemon. `path` is overridable so a gateway
 * that keeps its own state dir writes there instead of the daemon's home.
 */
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

  let said = false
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
     * bridges sharing this file cannot overwrite each other's cards. A lock that cannot be taken rejects with nothing
     * written: the caller still holds its cards and tries again. Said once, until a write goes through.
     */
    async merge(compute) {
      try {
        await withConfigLock(path, async () => {
          write(compute(await read()))
        }, { waitMs: CARD_LOCK_WAIT_MS })
        said = false
      } catch (err) {
        if (err instanceof ConfigLockError && !said) {
          said = true
          console.warn(`[permission-cards] the card store cannot be locked (${err.reason}); the file is unchanged and the write will be tried again`)
        }
        throw err
      }
    },
  }
}
