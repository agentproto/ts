/**
 * `/reach/*` HTTP routes: unauthenticated, remote, oversized and
 * foreign-origin requests fail; a valid loopback request works; tokens never
 * appear in replies or logs.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ConnectDescriptor } from "@agentproto/reach"
import { CONNECT_CONTRACT_VERSION } from "@agentproto/reach"

import { handleReachRoutes } from "../reach.js"
import { createReachConnectOrchestrator, type ReachConnectOrchestrator } from "../../../reach/connect/orchestrator.js"
import { createFileReachConnectionStore } from "../../../reach/connect/store.js"
import type { ReachSecretStore } from "../../../reach/connect/secrets.js"

const TOKEN = "daemon-bearer-token-xyz"
const PROOF = "123456:SUPER_SECRET_BOT_TOKEN"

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

function fakeSecrets(): ReachSecretStore {
  const values = new Map<string, string>()
  const key = (backend: string, ref: { service: string; account: string }) =>
    `${backend}\u0000${ref.service}:${ref.account}`
  return {
    async backend() {
      return { id: "fake-keychain", label: "Fake Keychain", osEncrypted: true }
    },
    async write(ref, value, opts) {
      values.set(key(opts.backendId, ref), value)
    },
    async read(ref, opts = {}) {
      const value = values.get(key(opts.backendId ?? "fake-keychain", ref))
      return value !== undefined ? { ok: true, value } : { ok: false, error: "secret_unreadable" }
    },
    async delete(ref, backendId) {
      values.delete(key(backendId, ref))
    },
  }
}

function fakeDescriptor(over: { verifyThrows?: boolean } = {}): ConnectDescriptor {
  return {
    contract: CONNECT_CONTRACT_VERSION,
    kind: "fake",
    proofPrompt: "fake credential",
    async verify(proof) {
      if (over.verifyThrows) throw new Error(`boom ${proof}`)
      if (proof !== PROOF) return { ok: false, error: "proof_refused" }
      return { ok: true, identity: { botId: "42", username: "fake_bot" } }
    },
    binding: { eligibleMessage: event => event.kind === "message" && event.chatType === "private" },
    async poll(request) {
      await new Promise<void>(resolve => {
        if (request.signal?.aborted) return resolve()
        const timer = setTimeout(resolve, 20)
        request.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true },
        )
      })
      return { ok: true, updates: [] }
    },
    testCard: {
      async send() {
        return { ok: true, messageId: "1" }
      },
      parseCallback: () => undefined,
      async acknowledge() {},
    },
  }
}

describe("/reach routes", () => {
  let dir: string
  let server: Server | undefined
  let orchestrator: ReachConnectOrchestrator | undefined
  let logs: string[] = []
  let spies: Array<{ mockRestore(): void }> = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "reach-routes-"))
    logs = []
    spies = [
      vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "))
      }),
      vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "))
      }),
      vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "))
      }),
    ]
  })

  afterEach(async () => {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
    server = undefined
    await orchestrator?.stop()
    orchestrator = undefined
    for (const spy of spies) spy.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  })

  async function boot(over: { verifyThrows?: boolean; storeBlocked?: boolean } = {}): Promise<string> {
    const port = await freePort()
    orchestrator = createReachConnectOrchestrator({
      descriptors: new Map([["fake", fakeDescriptor(over)]]),
      store: createFileReachConnectionStore({ dir }),
      secrets: fakeSecrets(),
      verifyRetryDelaysMs: [1],
      pollRetryDelaysMs: [5],
      pollTimeoutMs: 20,
      onError: err => console.warn(String(err)),
    })
    if (over.storeBlocked) {
      await expect(orchestrator.start()).rejects.toThrow("store guard remains")
    } else {
      await orchestrator.start()
    }
    const reach = orchestrator
    server = createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0] ?? "/"
      void handleReachRoutes(req, res, path, { orchestrator: reach, token: TOKEN })
        .then(handled => {
          if (!handled) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "not_found" }))
          }
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "internal_error" }))
        })
    })
    await new Promise<void>(resolve => server!.listen(port, "127.0.0.1", resolve))
    return `http://127.0.0.1:${port}`
  }

  const auth = { authorization: `Bearer ${TOKEN}` }
  const jsonHeaders = { ...auth, "content-type": "application/json" }

  it("returns guard recovery instructions to the authenticated CLI", async () => {
    const guard = join(dir, "lock.json.guard")
    writeFileSync(guard, "unreadable")
    const base = await boot({ storeBlocked: true })
    const requests = [
      fetch(`${base}/reach/connections`, { headers: auth }),
      fetch(`${base}/reach/connect`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ kind: "fake", proof: PROOF }),
      }),
      fetch(`${base}/reach/connections/example/test`, { method: "POST", headers: auth }),
    ]
    for (const response of await Promise.all(requests)) {
      expect(response.status).toBe(409)
      const body = await response.json() as { error: string; message: string }
      expect(body.error).toBe("store_locked")
      expect(body.message).toContain(guard)
      expect(body.message).toContain(process.platform === "win32" ? "Remove-Item -LiteralPath" : "rm --")
      expect(body.message).not.toContain(PROOF)
    }
  })

  it("refuses unauthenticated, remote, foreign-origin and oversized requests", async () => {
    const base = await boot()
    const connectBody = JSON.stringify({ kind: "fake", proof: PROOF })

    const unauth = await fetch(`${base}/reach/connect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: connectBody,
    })
    expect(unauth.status).toBe(401)
    expect(await unauth.json()).toMatchObject({ error: "unauthorized" })

    for (const [method, path] of [
      ["GET", "/reach/connections"],
      ["GET", "/reach/connect/abc"],
      ["POST", "/reach/connections/rc_1/test"],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method })
      expect(res.status, `${method} ${path}`).toBe(401)
    }

    const remote = await fetch(`${base}/reach/connect`, {
      method: "POST",
      headers: { ...jsonHeaders, "x-forwarded-for": "203.0.113.5" },
      body: connectBody,
    })
    expect(remote.status).toBe(403)
    expect(await remote.json()).toMatchObject({ error: "loopback_required" })

    for (const origin of ["https://elsewhere.example", "null"]) {
      const res = await fetch(`${base}/reach/connections`, {
        headers: { ...auth, origin },
      })
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ error: "forbidden_origin" })
      const post = await fetch(`${base}/reach/connect`, {
        method: "POST",
        headers: { ...jsonHeaders, origin },
        body: connectBody,
      })
      expect(post.status).toBe(403)
      expect(await post.json()).toMatchObject({ error: "forbidden_origin" })
    }

    const oversized = await fetch(`${base}/reach/connect`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ kind: "fake", proof: "x".repeat(9000) }),
    })
    expect(oversized.status).toBe(413)
    expect(await oversized.json()).toMatchObject({ error: "body_too_large" })

    const badType = await fetch(`${base}/reach/connect`, {
      method: "POST",
      headers: { ...auth, "content-type": "text/plain" },
      body: connectBody,
    })
    expect(badType.status).toBe(415)
    expect(await badType.json()).toMatchObject({ error: "unsupported_media_type" })

    const badJson = await fetch(`${base}/reach/connect`, {
      method: "POST",
      headers: jsonHeaders,
      body: "{not json",
    })
    expect(badJson.status).toBe(400)
    const missing = await fetch(`${base}/reach/connect`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ kind: "fake" }),
    })
    expect(missing.status).toBe(400)
    expect(await missing.json()).toMatchObject({ error: "invalid_input" })
  })

  it("serves an authenticated loopback connect and never returns the token", async () => {
    const base = await boot()
    const res = await fetch(`${base}/reach/connect`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ kind: "fake", proof: PROOF }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    const text = await res.text()
    expect(text).not.toContain(PROOF)
    expect(text).not.toContain(TOKEN)
    const initial = JSON.parse(text) as { id: string; pairingCode: string }
    expect(initial.pairingCode).toMatch(/^\d{6}$/)

    const progressRes = await fetch(`${base}/reach/connect/${encodeURIComponent(initial.id)}`, {
      headers: auth,
    })
    expect(progressRes.status).toBe(200)
    const progressText = await progressRes.text()
    expect(progressText).not.toContain(PROOF)
    expect(progressText).not.toContain(TOKEN)
    expect(progressText).not.toContain(initial.pairingCode)
    expect(JSON.parse(progressText)).toMatchObject({ id: initial.id, status: "waiting_for_code" })

    const list = await fetch(`${base}/reach/connections`, { headers: auth })
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({ connections: [] })

    const unknown = await fetch(`${base}/reach/connections/nope/test`, {
      method: "POST",
      headers: jsonHeaders,
      body: "{}",
    })
    expect(unknown.status).toBe(404)
    const wrongMethod = await fetch(`${base}/reach/connect/${encodeURIComponent(initial.id)}`, {
      method: "POST",
      headers: jsonHeaders,
      body: "{}",
    })
    expect(wrongMethod.status).toBe(405)
    const notFound = await fetch(`${base}/reach/connect/unknown.id`, { headers: auth })
    expect(notFound.status).toBe(404)

    expect(logs.join("\n")).not.toContain(PROOF)
    expect(logs.join("\n")).not.toContain(TOKEN)
  })

  it("redacts a refused proof and internal errors from replies and logs", async () => {
    const base = await boot()
    const refused = await fetch(`${base}/reach/connect`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ kind: "fake", proof: "wrong-secret-proof" }),
    })
    expect(refused.status).toBe(400)
    const refusedText = await refused.text()
    expect(refusedText).toContain("proof_refused")
    expect(refusedText).not.toContain("wrong-secret-proof")

    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = undefined
    await orchestrator?.stop()
    orchestrator = undefined
    const base2 = await boot({ verifyThrows: true })
    const failing = await fetch(`${base2}/reach/connect`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ kind: "fake", proof: "leaky-thrown-secret" }),
    })
    expect(failing.status).toBe(502)
    const failingText = await failing.text()
    expect(failingText).not.toContain("leaky-thrown-secret")
    expect(logs.join("\n")).not.toContain("leaky-thrown-secret")
    expect(logs.join("\n")).not.toContain(PROOF)
  })
})
