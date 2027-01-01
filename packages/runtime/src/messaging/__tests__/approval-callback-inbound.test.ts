import { Readable } from "node:stream"
import { describe, expect, it, vi } from "vitest"

import { createInboundEndpointStore } from "../inbound-endpoints.js"
import { handleProviderInbound } from "../http-inbound.js"

const secret = "fixture-secret"

function makeReq(body: unknown, headers: Record<string, string> = {}) {
  return Object.assign(Readable.from([JSON.stringify(body)]), { headers }) as never
}

function makeRes() {
  return { writeHead: vi.fn(), end: vi.fn() } as never
}

describe("Telegram owner callback inbound gate", () => {
  it("unsigned inbound and daemon bearer cannot submit a Telegram owner callback", async () => {
    // Unsigned endpoint (no secret): a public request is rejected before any callback handling.
    {
      const store = createInboundEndpointStore({ filePath: "/tmp/nonexistent-approval-callback-test.json" })
      // force an unsigned entry in memory by upserting without secret via internal shape
      // Easier: build a store-like object.
      const endpoint = { slug: "approval", provider: "telegram" as const, alias: "default", enabled: true, mode: "route-or-spawn" as const, createdTs: 1 }
      const endpointStore = { get: (slug: string) => (slug === "approval" ? endpoint : undefined) } as any
      const callback = vi.fn(async () => ({ handled: true }))
      const req = makeReq({ callback_query: { id: "q1", from: { id: 42 }, message: { message_id: 1, chat: { id: 100 } }, data: "apr:tok:a" } })
      const res = makeRes()
      await handleProviderInbound(req, res, "approval", {
        endpointStore,
        permissionCallbacks: { alias: "default", handleUpdate: callback },
        isPublicRequest: () => true,
        checkSessionsToken: () => "ok",
        rejectUnauthorizedSession: vi.fn(),
      } as never)
      expect(callback).not.toHaveBeenCalled()
      expect((res as any).writeHead).toHaveBeenCalledWith(401, expect.anything())
      expect((res as any).end.mock.calls[0]?.[0]).toContain("signature_required")
    }

    // No secret but non-public with daemon/general bearer: passes auth gate but must NOT reach
    // the Telegram owner callback path (that path requires a signed endpoint secret).
    {
      const endpoint = { slug: "approval", provider: "telegram" as const, alias: "default", enabled: true, mode: "route-or-spawn" as const, createdTs: 1 }
      const endpointStore = { get: (slug: string) => (slug === "approval" ? endpoint : undefined) } as any
      const callback = vi.fn(async () => ({ handled: true }))
      const route = vi.fn(async () => ({ action: "ignored", reason: "no_text" }))
      const req = makeReq({ callback_query: { id: "q1", from: { id: 42 }, message: { message_id: 1, chat: { id: 100 } }, data: "apr:tok:a" } })
      const res = makeRes()
      await handleProviderInbound(req, res, "approval", {
        endpointStore,
        permissionCallbacks: { alias: "default", handleUpdate: callback },
        isPublicRequest: () => false,
        checkSessionsToken: () => "ok",
        rejectUnauthorizedSession: vi.fn(),
        routeInboundMessage: route,
      } as never)
      expect(callback).not.toHaveBeenCalled()
      // It was treated as a normal inbound payload (not a permission callback).
      const body = JSON.parse(String((res as any).end.mock.calls[0]?.[0] ?? "{}"))
      expect(body.action).not.toBe("permission_callback")
    }

    // Signed endpoint but wrong alias: must not reach callback handler.
    {
      const endpoint = { slug: "approval", provider: "telegram" as const, alias: "other-bot", secret, enabled: true, mode: "route-or-spawn" as const, createdTs: 1, ownerProof: true }
      const endpointStore = { get: (slug: string) => (slug === "approval" ? endpoint : undefined) } as any
      const callback = vi.fn(async () => ({ handled: true }))
      const route = vi.fn(async () => ({ action: "ignored", reason: "no_text" }))
      const req = makeReq(
        { callback_query: { id: "q1", from: { id: 42 }, message: { message_id: 1, chat: { id: 100 } }, data: "apr:tok:a" } },
        { "x-telegram-bot-api-secret-token": secret },
      )
      const res = makeRes()
      await handleProviderInbound(req, res, "approval", {
        endpointStore,
        permissionCallbacks: { alias: "default", handleUpdate: callback },
        isPublicRequest: () => true,
        checkSessionsToken: () => "ok",
        rejectUnauthorizedSession: vi.fn(),
        routeInboundMessage: route,
      } as never)
      expect(callback).not.toHaveBeenCalled()
    }
  })
})
