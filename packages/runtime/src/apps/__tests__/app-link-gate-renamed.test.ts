/**
 * A link-session token minted for either id of a renamed app
 * (`RENAMED_APPS`) is accepted for the other during the transition, and for
 * nothing wider.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import type { IncomingMessage, ServerResponse } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { appLinkToolCallAuth, guardBoundSessionRead, guardLegacyLinkSession, refusesLegacyLinkSession, registerLinkPolicyRegistry } from "../link-gate.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../link-token.js"
import { CONFIG_FILE_PATH } from "../../config/save-config.js"

const OLD = "@agentik/session-chat"
const NEW = "@agentproto/session-chat"

function requestWith(headers: IncomingMessage["headers"], url = "/"): IncomingMessage {
  return { headers, url, method: "GET" } as unknown as IncomingMessage
}

describe("appLinkToolCallAuth across a renamed app's ids", () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  async function reqFor(appId: string, ttlMs = 60_000): Promise<{ req: IncomingMessage; keyPath: string }> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-link-gate-renamed-"))
    const keyPath = join(dir, "app_link_hmac")
    const { token } = mintAppLinkSessionToken({ appId, claims: { telegramUserId: "42", sessionId: "sess_example" }, ttlMs, keyPath })
    return { req: requestWith({ authorization: `Bearer ${token}` }), keyPath }
  }

  it("a token for the old id opens the new id, and the other way round", async () => {
    const a = await reqFor(OLD)
    expect(appLinkToolCallAuth(a.req, NEW, a.keyPath)?.appId).toBe(OLD)
    expect(appLinkToolCallAuth(a.req, OLD, a.keyPath)?.appId).toBe(OLD)
    const b = await reqFor(NEW)
    expect(appLinkToolCallAuth(b.req, OLD, b.keyPath)?.appId).toBe(NEW)
    expect(appLinkToolCallAuth(b.req, NEW, b.keyPath)?.appId).toBe(NEW)
  })

  it("nothing wider than those two ids", async () => {
    const a = await reqFor(OLD)
    expect(appLinkToolCallAuth(a.req, "@agentik/other", a.keyPath)).toBeUndefined()
    expect(appLinkToolCallAuth(a.req, "@agentproto/other", a.keyPath)).toBeUndefined()
    const other = await reqFor("@agentik/other")
    expect(appLinkToolCallAuth(other.req, NEW, other.keyPath)).toBeUndefined()
    expect(appLinkToolCallAuth(other.req, OLD, other.keyPath)).toBeUndefined()
  })

  it("holds an already issued session on an invalid policy and revokes it on a valid refusal", async () => {
    const { req, keyPath } = await reqFor(OLD)
    const dispose = registerLinkPolicyRegistry(keyPath, {
      getApp: id => id === NEW ? { ui: { linkRoute: "telegram-allowed" } } : undefined,
    })
    const set = (raw: string) => writeFile(CONFIG_FILE_PATH(), raw)
    const check = () => {
      const request = requestWith(req.headers, req.url)
      let status: number | undefined
      const response = { writeHead(code: number) { status = code }, end() {} }
      const refused = guardLegacyLinkSession(request, response as unknown as ServerResponse, keyPath)
      expect(status).toBe(refused ? 403 : undefined)
      expect(appLinkToolCallAuth(request, NEW, keyPath) === undefined).toBe(refused)
      return refused
    }
    try {
      await set('{"daemon":{"label":"linkPolicy"}}')
      expect(check()).toBe(false)
      await set('{"apps":{"linkPolicy":null}}')
      expect(check()).toBe(true)
      await set('{"apps":{"linkPolicy":{"enabled":true}}}')
      expect(check()).toBe(false)
      await set(JSON.stringify({ apps: { linkPolicy: { enabled: true, overrides: { [NEW]: "end-to-end-only" } } } }))
      expect(check()).toBe(true)
      await set("{}")
      expect(check()).toBe(true)
    } finally {
      dispose()
    }
  })

  it("restores the previous registry when the latest registration is disposed", async () => {
    const { req, keyPath } = await reqFor(OLD)
    await writeFile(CONFIG_FILE_PATH(), '{"apps":{"linkPolicy":{"enabled":true}}}')
    const registry = { getApp: (id: string) => id === NEW ? { ui: { linkRoute: "telegram-allowed" } } : undefined }
    const first = registerLinkPolicyRegistry(keyPath, registry)
    const second = registerLinkPolicyRegistry(keyPath, registry)
    const third = registerLinkPolicyRegistry(keyPath, registry)
    try {
      second()
      third()
      expect(refusesLegacyLinkSession(req, keyPath)).toBe(false)
    } finally {
      first()
      second()
      third()
    }
  })

  it("accepts a legacy session again when its app returns to the registry", async () => {
    const { req, keyPath } = await reqFor(OLD)
    await writeFile(CONFIG_FILE_PATH(), '{"apps":{"linkPolicy":{"enabled":true}}}')
    let installed = false
    const dispose = registerLinkPolicyRegistry(keyPath, {
      getApp: id => installed && id === NEW ? { ui: { linkRoute: "telegram-allowed" } } : undefined,
    })
    try {
      expect(refusesLegacyLinkSession(req, keyPath)).toBe(true)
      installed = true
      expect(refusesLegacyLinkSession(requestWith(req.headers), keyPath)).toBe(false)
    } finally {
      dispose()
    }
  })

  it.each(["events/stream", "live.mjpeg", "screencast.mjpg"])("re-checks the legacy policy on an open %s response", async suffix => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
    const { req, keyPath } = await reqFor(OLD, 1_000)
    const dispose = registerLinkPolicyRegistry(keyPath, {
      getApp: id => id === NEW ? { ui: { linkRoute: "end-to-end-only" } } : undefined,
    })
    const response = Object.assign(new EventEmitter(), { end: vi.fn() })
    const closedResponse = Object.assign(new EventEmitter(), { end: vi.fn() })
    const path = `/sessions/sess_example/${suffix}`
    try {
      for (const stream of [response, closedResponse]) {
        expect(await guardBoundSessionRead(requestWith(req.headers, path),
          stream as unknown as ServerResponse, path, keyPath, 5)).toBe(false)
      }
      closedResponse.emit("close")
      expect(vi.getTimerCount()).toBe(1)
      vi.setSystemTime(Date.now() + 2_000)
      vi.advanceTimersByTime(5)
      expect(response.end).not.toHaveBeenCalled()
      await writeFile(CONFIG_FILE_PATH(), '{"apps":{"linkPolicy":{"enabled":true}}}')
      vi.advanceTimersByTime(5)
      expect(response.end).toHaveBeenCalledOnce()
      expect(closedResponse.end).not.toHaveBeenCalled()
    } finally {
      response.emit("close")
      closedResponse.emit("close")
      dispose()
      vi.useRealTimers()
    }
  })

  it("closes a live response when the enabled policy's config becomes damaged", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const { req, keyPath } = await reqFor(OLD)
    const dispose = registerLinkPolicyRegistry(keyPath, {
      getApp: id => id === NEW ? { ui: { linkRoute: "telegram-allowed" } } : undefined,
    })
    const response = Object.assign(new EventEmitter(), { end: vi.fn() })
    const path = "/sessions/sess_example/events/stream"
    const httpRequest = () => requestWith(req.headers, path)
    const configPath = CONFIG_FILE_PATH()
    try {
      await writeFile(configPath, '{"apps":{"linkPolicy":{"enabled":true}}}')
      expect(await guardBoundSessionRead(httpRequest(), response as unknown as ServerResponse, path, keyPath, 5)).toBe(false)
      await writeFile(configPath, '{"daemon":')
      expect(refusesLegacyLinkSession(httpRequest(), keyPath)).toBe(true)
      vi.advanceTimersByTime(5)
      expect(response.end).toHaveBeenCalledOnce()

      await writeFile(configPath, "{}")
      expect(refusesLegacyLinkSession(httpRequest(), keyPath)).toBe(false)
    } finally {
      response.emit("close")
      dispose()
      vi.useRealTimers()
    }
  })
})
