import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { ensureOperatorCredentialFile, keyOfSecret, OPERATOR_CREDENTIAL_HEADER, readOperatorCredential, sha256Hex, verifyOperatorProof } from "@agentproto/runtime/operator-credential"
import { DaemonUpstream } from "../commands/mcp-bridge-upstream.js"

let home: string
let prev: { home?: string; session?: string }
let server: Server
const seen: Array<string | undefined> = []
const requests: Array<{ method: string; target: string; body: string; proof: string | undefined }> = []

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "op-bridge-"))
  prev = { home: process.env.AGENTPROTO_HOME, session: process.env.AGENTPROTO_SESSION_ID }
  process.env.AGENTPROTO_HOME = home
  delete process.env.AGENTPROTO_SESSION_ID
  seen.length = 0
  requests.length = 0
  server = createServer((req, res) => {
    const proof = req.headers[OPERATOR_CREDENTIAL_HEADER] as string | undefined
    seen.push(proof)
    let body = ""
    req.on("data", c => (body += c))
    req.on("end", () => {
      requests.push({ method: req.method ?? "", target: req.url ?? "", body, proof })
      res.writeHead(500)
      res.end("no")
    })
  })
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
})
afterEach(async () => {
  if (prev.home === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev.home
  if (prev.session === undefined) delete process.env.AGENTPROTO_SESSION_ID
  else process.env.AGENTPROTO_SESSION_ID = prev.session
  await new Promise<void>(r => server.close(() => r()))
  rmSync(home, { recursive: true, force: true })
})

const urlOf = (query = ""): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp${query}`
const probe = (url: string) => new DaemonUpstream(url, url, {}, 1000, () => {}).probeOnce()

describe("mcp-bridge presents the operator credential", () => {
  it("presents a proof bound to each request, computed from the file, including on the approval-cards surface", async () => {
    ensureOperatorCredentialFile()
    await probe(urlOf("?surface=approval-cards"))
    const secret = readOperatorCredential()!
    expect(requests.length).toBeGreaterThan(0)
    const port = (server.address() as AddressInfo).port
    for (const r of requests) {
      expect(r.proof).toBeDefined()
      expect(r.proof).not.toContain(secret)
      expect(
        verifyOperatorProof(keyOfSecret(secret), r.proof!, { method: r.method, host: "127.0.0.1", port, target: r.target, bodySha256: sha256Hex(r.body) }),
      ).toBe(true)
    }
  })

  it("never from a daemon session or for a caller-session URL; nothing when the file is unreadable", async () => {
    await probe(urlOf())
    ensureOperatorCredentialFile()
    process.env.AGENTPROTO_SESSION_ID = "s1"
    await probe(urlOf())
    delete process.env.AGENTPROTO_SESSION_ID
    await probe(urlOf("?callerSessionId=s1"))
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every(v => v === undefined)).toBe(true)
  })
})
