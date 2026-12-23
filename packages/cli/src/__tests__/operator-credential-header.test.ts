import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { ensureOperatorCredentialFile, OPERATOR_CREDENTIAL_HEADER, readOperatorCredential } from "@agentproto/runtime/operator-credential"
import { httpPostJson, loopbackOperatorHeaders } from "../commands/_daemon-helpers.js"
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

async function listen(seen: Array<string | undefined>): Promise<string> {
  server = createServer((req, res) => {
    seen.push(req.headers[OPERATOR_CREDENTIAL_HEADER] as string | undefined)
    res.writeHead(200, { "content-type": "application/json" })
    res.end("{}")
  })
  await new Promise<void>(r => server!.listen(0, "127.0.0.1", r))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/x`
}

describe("CLI presents the operator credential", () => {
  it("on a local call, read at call time; not from a daemon session; not for a remote host", async () => {
    ensureOperatorCredentialFile()
    const seen: Array<string | undefined> = []
    const url = await listen(seen)
    await httpPostJson(url, {})
    process.env.AGENTPROTO_SESSION_ID = "s1"
    await httpPostJson(url, {})
    expect(seen).toEqual([readOperatorCredential(), undefined])
    expect(loopbackOperatorHeaders("https://example.com/x")).toEqual({})
  })

  it("an unreadable file means an ordinary anonymous call", async () => {
    const seen: Array<string | undefined> = []
    await httpPostJson(await listen(seen), {})
    expect(seen).toEqual([undefined])
  })

  it("status and rotate never print the value", async () => {
    ensureOperatorCredentialFile()
    const secret = readOperatorCredential()!
    const out: string[] = []
    const orig = console.log
    console.log = (...a: unknown[]) => void out.push(a.join(" "))
    try {
      expect(await runOperatorCredential(["status"])).toBe(0)
      expect(await runOperatorCredential(["rotate"])).toBe(0)
    } finally {
      console.log = orig
    }
    const text = out.join("\n")
    expect(text).not.toContain(secret)
    expect(text).not.toContain(readOperatorCredential()!)
    expect(readOperatorCredential()).not.toBe(secret)
  })
})
