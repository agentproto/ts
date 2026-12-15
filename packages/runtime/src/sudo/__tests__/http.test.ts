import { createServer } from "node:http"
import { describe, expect, it } from "vitest"
import { HOST_SCOPE_HEADER, PAIRING_FINGERPRINT_HEADER } from "../../http/routes/shared.js"
import { handleSudoHttp } from "../http.js"
import { createSudoService } from "../service.js"

const token = "test-daemon-token"
const allowed = "ab".repeat(16)
const pkg = { operation: "install", id: "Test.Package", source: "winget", version: "1.2.3" }

describe("sudo HTTP authorization", () => {
  it("requires the daemon bearer and an allowlisted host pairing for peer requests", async () => {
    const service = createSudoService({ machine: "pc", packages: [pkg], incomingPeers: [allowed] })
    const listener = createServer((req, res) => {
      void handleSudoHttp(req.url ?? "/", req, res, service, token).then(handled => {
        if (!handled) res.writeHead(404).end()
      }).catch(() => { res.writeHead(500).end() })
    })
    await new Promise<void>(ready => listener.listen(0, "127.0.0.1", ready))
    try {
      const bound = listener.address()
      if (!bound || typeof bound === "string") throw new Error("expected TCP listener")
      const call = (path: string, target: string, headers: Record<string, string>) =>
        fetch("http://127.0.0.1:" + bound.port + "/sudo/v1/" + path, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ ...pkg, target }),
        })
      const post = (path: string, body: unknown, headers: Record<string, string>) =>
        fetch("http://127.0.0.1:" + bound.port + "/sudo/v1/" + path, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        })
      const local = { authorization: "Bearer " + token }
      const peer = { ...local, [HOST_SCOPE_HEADER]: "1", [PAIRING_FINGERPRINT_HEADER]: allowed }
      expect((await call("request", "local", {})).status).toBe(403)
      expect((await call("request", "local", { ...local, [PAIRING_FINGERPRINT_HEADER]: allowed })).status).toBe(403)
      expect((await call("request", "local", peer)).status).toBe(403)
      expect((await call("peer/request", "pc", local)).status).toBe(403)
      expect((await call("peer/request", "pc", { ...peer, [HOST_SCOPE_HEADER]: "0" })).status).toBe(403)
      expect((await call("peer/request", "pc", { ...peer, origin: "https://example.test" })).status).toBe(403)
      expect(await (await call("peer/request", "pc", { ...peer, [PAIRING_FINGERPRINT_HEADER]: "cd".repeat(16) })).json())
        .toEqual({ ok: false, error: "peer_not_authorized" })
      const receipt = (await (await call("peer/request", "pc", peer)).json()) as { id: string }
      expect(receipt.id).toMatch(/^[0-9a-f-]{36}$/)
      expect(await (await post("peer/status", { id: receipt.id, target: "pc" }, peer)).json())
        .toMatchObject({ ok: true, id: receipt.id })
      expect(await (await call("request", "local", local)).json()).toMatchObject({ ok: true, machine: "pc" })
    } finally {
      listener.closeAllConnections()
      await new Promise<void>(resolve => listener.close(() => resolve()))
    }
  })
})
