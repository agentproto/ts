/**
 * `RemoteController.enable()`'s opt-in `phoneUrl`: a single link a browser
 * without service workers can open, with the bearer riding in a URL
 * *fragment* (`#token=`), never a `?` query string. It is emitted only when
 * the caller passes `phoneLink: true` AND `isSessionChatInstalled` says yes:
 *   `<publicUrl>/apps/@agentproto/session-chat/ui#token=<t>`. Phones pair
 *   through rendezvous by default.
 * Mocks the quick-tunnel provider so no real `cloudflared` process is
 * spawned; `start()` resolves immediately with a fake public URL.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

vi.mock("node:crypto", async importOriginal => ({
  ...await importOriginal<typeof import("node:crypto")>(),
  randomBytes: (length: number) => Buffer.alloc(length, 0x2a),
}))

const BEARER = Buffer.alloc(32, 0x2a).toString("base64url")
const FAKE_PUBLIC_URL = "https://fake-tunnel.trycloudflare.com"

vi.mock("../remote-providers/quick.js", () => ({
  quickTunnelProvider: () => ({
    id: "quick",
    async start() {
      return { publicUrl: FAKE_PUBLIC_URL, pid: 987_654_242 }
    },
    async stop() {},
  }),
}))

import { RemoteController } from "../remote-controller.js"

describe("RemoteController.enable() — phoneUrl", () => {
  let dir: string

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it("links straight into session-chat when phoneLink is opted in", async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-remote-phoneurl-"))
    const controller = new RemoteController({
      workspace: dir,
      port: 18790,
      isSessionChatInstalled: () => true,
    })
    const result = await controller.enable({ phoneLink: true })
    expect(result.bearerToken).toBe(BEARER)
    expect(JSON.stringify({ phoneUrl: result.phoneUrl })).toBe(
      `{"phoneUrl":"${FAKE_PUBLIC_URL}/apps/@agentproto/session-chat/ui#token=${BEARER}"}`,
    )
  })

  it.each(["off", "on", "invalid"] as const)("applies the %s policy to the phone link", async state => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-remote-phoneurl-"))
    const controller = new RemoteController({
      workspace: dir,
      port: 18790,
      isSessionChatInstalled: () => true,
      readLinkPolicy: async () => state === "on" ? { state, overrides: {} } : { state },
    })
    const result = await controller.enable({ phoneLink: true })
    if (state === "off") {
      expect(JSON.stringify({ phoneUrl: result.phoneUrl, refusal: result.phoneLinkRefusal }))
        .toBe(`{"phoneUrl":"${FAKE_PUBLIC_URL}/apps/@agentproto/session-chat/ui#token=${BEARER}"}`)
    } else {
      expect(result.phoneUrl).toBeUndefined()
      expect(result.phoneLinkRefusal).toBe(state === "on"
        ? "Pair this browser with the machine."
        : "Fix the host app link policy settings.")
    }
  })

  it("omits phoneUrl by default even when session-chat is installed", async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-remote-phoneurl-"))
    const controller = new RemoteController({
      workspace: dir,
      port: 18790,
      isSessionChatInstalled: () => true,
    })
    const result = await controller.enable({})
    expect(result.bearerToken).toBeTruthy()
    expect(result.mcpEndpoint).toBe(`${FAKE_PUBLIC_URL}/mcp`)
    expect(result.phoneUrl).toBeUndefined()
  })

  it("omits phoneUrl when session-chat isn't installed (no hosted panel fallback)", async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-remote-phoneurl-"))
    const controller = new RemoteController({
      workspace: dir,
      port: 18790,
      isSessionChatInstalled: () => false,
    })
    const result = await controller.enable({})
    expect(result.bearerToken).toBeTruthy()
    expect(result.mcpEndpoint).toBe(`${FAKE_PUBLIC_URL}/mcp`)
    expect(result.phoneUrl).toBeUndefined()
  })

  it("also omits phoneUrl when isSessionChatInstalled is omitted", async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-remote-phoneurl-"))
    const controller = new RemoteController({ workspace: dir, port: 18790 })
    const result = await controller.enable({})
    expect(result.bearerToken).toBeTruthy()
    expect(result.phoneUrl).toBeUndefined()
  })

  it("omits phoneUrl for a passthrough tunnel (targetPort != gateway port)", async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-remote-phoneurl-"))
    const controller = new RemoteController({
      workspace: dir,
      port: 18790,
      isSessionChatInstalled: () => true,
    })
    const result = await controller.enable({ targetPort: 54371, phoneLink: true })
    expect(result.exposesGateway).toBe(false)
    expect(result.bearerToken).toBeUndefined()
    expect(result.phoneUrl).toBeUndefined()
  })
})
