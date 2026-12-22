/**
 * `GET /devices` conditional GET: a strong ETag over the serialized device
 * list, stable across unchanged repeats, 304 with no body when `if-none-match`
 * matches.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { PairingRecord, PairingRegistry } from "../devices/pairing-registry.js"
import { DeviceAccessStore, setDeviceAccessStoreForTests } from "../devices/access.js"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return {
    start() {},
    stop() {},
    async fireNow() {},
  }
}

async function mcpServerFactory() {
  const { createMcpServer } = await import("@agentproto/mcp-server")
  return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
}

const pairing: PairingRecord = {
  clientPub: "client-pub",
  name: "office-mac@example.com",
  fingerprint: "fp-office",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeen: "2026-01-02T00:00:00.000Z",
  pairRoot: "pair-root",
  rendezvousUrl: "ws://rendezvous.example.com/v1",
}

function fakePairings(): PairingRegistry {
  return {
    list: async () => [pairing],
    rename: async () => false,
    revoke: async () => false,
    isOnline: () => true,
  } as unknown as PairingRegistry
}

describe("GET /devices — strong ETag and 304", () => {
  let stopServer: (() => Promise<void>) | undefined

  afterEach(async () => {
    await stopServer?.()
    stopServer = undefined
    setDeviceAccessStoreForTests(undefined)
  })

  async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
    setDeviceAccessStoreForTests(new DeviceAccessStore({ persist: false }))
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      pairings: fakePairings(),
      meta: { workspace: process.cwd(), registered: [] },
    })
    stopServer = () => http.stop()
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
      stopServer = undefined
    }
  }

  it("serves a strong ETag, keeps it across unchanged reads, and 304s with an empty body", async () => {
    await withServer(async base => {
      const first = await fetch(`${base}/devices`)
      expect(first.status).toBe(200)
      const etag = first.headers.get("etag")
      expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/)
      const body = (await first.json()) as { devices: Array<Record<string, unknown>> }
      expect(body.devices).toEqual([
        expect.objectContaining({
          fingerprint: "fp-office",
          name: "office-mac@example.com",
          online: true,
        }),
      ])

      const second = await fetch(`${base}/devices`)
      expect(second.status).toBe(200)
      expect(second.headers.get("etag")).toBe(etag)
      await second.text()

      const cached = await fetch(`${base}/devices`, {
        headers: { "if-none-match": etag! },
      })
      expect(cached.status).toBe(304)
      expect(cached.headers.get("etag")).toBe(etag)
      expect(await cached.text()).toBe("")
    })
  })
})
