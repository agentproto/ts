import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  ensureOperatorCredentialFile,
  keyOfSecret,
  operatorCredentialPath,
  OPERATOR_CREDENTIAL_HEADER,
  readOperatorCredential,
  sha256Hex,
  verifyOperatorProof,
} from "@agentproto/runtime/operator-credential"
import { daemonFetch, httpPostJson, loopbackOperatorHeaders } from "../commands/_daemon-helpers.js"
import { runOperatorCredential } from "../commands/operator-credential.js"

let home: string
let prevHome: string | undefined
let prevSession: string | undefined
let server: Server | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "op-cli-"))
  prevHome = process.env.AGENTPROTO_HOME
  prevSession = process.env.AGENTPROTO_SESSION_ID
  process.env.AGENTPROTO_HOME = home
  delete process.env.AGENTPROTO_SESSION_ID
})
afterEach(async () => {
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  if (prevSession === undefined) delete process.env.AGENTPROTO_SESSION_ID
  else process.env.AGENTPROTO_SESSION_ID = prevSession
  await new Promise<void>(r => (server ? server.close(() => r()) : r()))
  server = undefined
  rmSync(home, { recursive: true, force: true })
})

const bodies: string[] = []
async function listen(seen: Array<string | undefined>): Promise<string> {
  server = createServer((req, res) => {
    // The daemon-home probe (GET /health) before a write is not a call under test.
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ status: "ok" }))
      return
    }
    seen.push(req.headers[OPERATOR_CREDENTIAL_HEADER] as string | undefined)
    let raw = ""
    req.on("data", c => (raw += c))
    req.on("end", () => {
      bodies.push(raw)
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{}")
    })
  })
  await new Promise<void>(r => server!.listen(0, "127.0.0.1", r))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/x`
}

describe("daemonFetch signs the body it can hash", () => {
  it("a byte body is signed for its content; a body it cannot hash gets no proof", async () => {
    ensureOperatorCredentialFile()
    const seen: Array<string | undefined> = []
    const url = await listen(seen)
    await daemonFetch(url, { method: "POST", body: new TextEncoder().encode('{"a":1}') })
    expect(seen[0]).toMatch(/^v1\./)
    const u = new URL(url)
    const key = keyOfSecret(readOperatorCredential()!)
    expect(
      verifyOperatorProof(key, seen[0]!, { method: "POST", host: u.hostname, port: Number(u.port), target: u.pathname, bodySha256: sha256Hex('{"a":1}') }),
    ).toBe(true)
    await daemonFetch(url, { method: "POST", body: new Blob(["x"]) })
    expect(seen[1]).toBeUndefined()
  })
})

describe("CLI presents an operator proof", () => {
  it("on a local call: a proof bound to that request, read at call time; never the secret", async () => {
    ensureOperatorCredentialFile()
    const secret = readOperatorCredential()!
    const seen: Array<string | undefined> = []
    const url = await listen(seen)
    const u = new URL(url)
    await httpPostJson(url, { a: 1 })
    expect(seen).toHaveLength(1)
    const proof = seen[0]!
    expect(proof).not.toContain(secret)
    expect(
      verifyOperatorProof(keyOfSecret(secret), proof, {
        method: "POST",
        host: "127.0.0.1",
        port: Number(u.port),
        target: u.pathname,
        bodySha256: sha256Hex(JSON.stringify({ a: 1 })),
      }),
    ).toBe(true)
    // The proof is for that body only.
    expect(
      verifyOperatorProof(keyOfSecret(secret), proof, { method: "POST", host: "127.0.0.1", port: Number(u.port), target: u.pathname, bodySha256: sha256Hex("{}") }),
    ).toBe(false)
  })

  it("not from a daemon session, not for a remote host", async () => {
    ensureOperatorCredentialFile()
    const seen: Array<string | undefined> = []
    const url = await listen(seen)
    process.env.AGENTPROTO_SESSION_ID = "s1"
    await httpPostJson(url, {})
    expect(seen).toEqual([undefined])
    delete process.env.AGENTPROTO_SESSION_ID
    expect(loopbackOperatorHeaders("https://example.com/x", "POST")).toEqual({})
  })

  it("an unreadable file means an ordinary anonymous call", async () => {
    const seen: Array<string | undefined> = []
    await httpPostJson(await listen(seen), {})
    expect(seen).toEqual([undefined])
  })

  it("status and rotate never print the value; status says when the content is not valid", async () => {
    ensureOperatorCredentialFile()
    const secret = readOperatorCredential()!
    const out: string[] = []
    const orig = console.log
    console.log = (...a: unknown[]) => void out.push(a.join(" "))
    try {
      expect(await runOperatorCredential(["status"])).toBe(0)
      expect(await runOperatorCredential(["rotate"])).toBe(0)
      writeFileSync(operatorCredentialPath(), "")
      expect(await runOperatorCredential(["status"])).toBe(1)
    } finally {
      console.log = orig
    }
    const text = out.join("\n")
    expect(text).not.toContain(secret)
    expect(text).toContain("empty or malformed")
  })
})
