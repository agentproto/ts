/**
 * A write the store could not make is not a card forgotten.
 *
 * The store's lock can be busy (another bridge, another daemon, the same file). The lock is held for one small read and write,
 * so the bridge waits a short while; when the wait runs out nothing was written and the store says so by rejecting. The bridge
 * then still holds its cards, and both ways of catching up are tried: the next write carries them, and the sweep writes them
 * even when no other card moves — otherwise a card whose write failed would be unknown to the next run and would never be
 * closed.
 *
 * Waiting on the file never delays Telegram: the bridge keeps closing the cards it can while a write waits.
 */

import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it, vi } from "vitest"

import { createPermissionTelegramBridge } from "@agentproto/reach-telegram"

import { filePermissionCardStore } from "../reach/permission-cards.js"
import { withConfigLock } from "../config/config-lock.js"

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const parked = (id: string) => ({ id, sessionId: "s", toolName: "mcp_imported_call", text: "?" })
const freshPath = async () => join(await mkdtemp(join(tmpdir(), "cards-")), "cards.json")

/** Hold the store's lock until the returned function is called. */
async function holdLock(path: string): Promise<() => Promise<void>> {
  const gate: { open?: () => void; ready?: () => void } = {}
  const opened = new Promise<void>(r => (gate.open = r))
  const ready = new Promise<void>(r => (gate.ready = r))
  const done = withConfigLock(path, async () => {
    gate.ready!()
    await opened
  })
  await ready
  return async () => {
    gate.open!()
    await done
  }
}

function bridgeOn(path: string, inbox: ReturnType<typeof parked>[]) {
  const sent: Array<{ method: string; body: Record<string, unknown> }> = []
  let messageSeq = 0
  const bridge = createPermissionTelegramBridge({
    events: { onAny: () => () => {} } as never,
    registry: {
      listPendingPermissions: () => [...inbox],
      respondPermission: async (id: string) => {
        inbox.splice(inbox.findIndex(p => p.id === id), 1)
        return { ok: true }
      },
    } as never,
    telegramCreds: { read: async () => ({ token: "111:a" }) } as never,
    alias: "default",
    chatId: "100",
    allowedUserIds: ["42"],
    reconcileMs: 0,
    onError: () => {},
    cards: filePermissionCardStore(path),
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ method: String(url).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> })
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++messageSeq } }))
    }) as typeof fetch,
  })
  return { bridge, edits: () => sent.filter(s => s.method === "editMessageText") }
}

const storedIds = async (path: string): Promise<string[]> => {
  try {
    return (JSON.parse(await readFile(path, "utf8")) as { cards: Array<{ permissionId: string }> }).cards
      .map(c => c.permissionId)
      .sort()
  } catch {
    return []
  }
}

vi.spyOn(console, "warn").mockImplementation(() => {})

it("a write that could not run is carried by the next one", async () => {
  const path = await freshPath()
  const a = bridgeOn(path, [parked("a"), parked("b")])
  a.bridge.start()
  await wait(20)
  const release = await holdLock(path)
  await a.bridge.announce("a")
  await release()
  // Nothing was written while the lock was held: the file still holds what it held.
  expect(await storedIds(path)).toEqual([])
  await a.bridge.announce("b")
  a.bridge.stop()
  expect(await storedIds(path)).toEqual(["a", "b"])
})

it("a write that could not run with no other card is written by the sweep, and a restart then closes the card", async () => {
  const path = await freshPath()
  const a = bridgeOn(path, [parked("a")])
  a.bridge.start()
  await wait(20)
  const release = await holdLock(path)
  await a.bridge.announce("a")
  await release()
  await a.bridge.reconcile()
  await a.bridge.reconcile()
  a.bridge.stop()

  const restarted = bridgeOn(path, [])
  restarted.bridge.start()
  await wait(150)
  restarted.bridge.stop()
  expect(restarted.edits()).toHaveLength(1)
})

it("a close that could not be written leaves the file at the next sweep", async () => {
  const path = await freshPath()
  const inbox = [parked("a")]
  const a = bridgeOn(path, inbox)
  a.bridge.start()
  await wait(20)
  await a.bridge.announce("a")
  inbox.length = 0
  const release = await holdLock(path)
  await a.bridge.reconcile()
  await release()
  await a.bridge.reconcile()
  a.bridge.stop()
  expect(await storedIds(path)).toEqual([])
})

it("a held lock does not delay the Telegram side of the other cards", async () => {
  const path = await freshPath()
  const inbox = [parked("a"), parked("b"), parked("c")]
  const a = bridgeOn(path, inbox)
  a.bridge.start()
  await wait(20)
  for (const id of ["a", "b", "c"]) await a.bridge.announce(id)
  inbox.length = 0
  const release = await holdLock(path)
  const sweeping = a.bridge.reconcile()
  await wait(1_000)
  const closedMeanwhile = a.edits().length
  await release()
  await sweeping
  a.bridge.stop()
  expect(closedMeanwhile).toBe(3)
})
