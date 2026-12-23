import { mkdtempSync, readdirSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  ensureOperatorCredentialFile,
  operatorCredentialHeaders,
  operatorCredentialPath,
  operatorCredentialState,
  OPERATOR_CREDENTIAL_HEADER,
  readOperatorCredential,
  rotateOperatorCredentialFile,
  urlNamesCallerSession,
} from "../client.js"
import { createOperatorCredentialStore } from "../credential.js"
import { EMPTY_BODY_SHA256, keyOfSecret } from "../proof.js"

let home: string
let prev: string | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "op-cred-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
})
afterEach(() => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  rmSync(home, { recursive: true, force: true })
})

const URL_LOCAL = "http://127.0.0.1:18790/mcp"

describe("operator credential file", () => {
  it("lives under AGENTPROTO_HOME, is created 0600 and never overwritten", () => {
    const path = operatorCredentialPath()
    expect(path).toBe(join(home, "operator-credential"))
    expect(ensureOperatorCredentialFile()).toBe("created")
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const first = readFileSync(path, "utf8")
    expect(ensureOperatorCredentialFile()).toBe("exists")
    expect(readFileSync(path, "utf8")).toBe(first)
    expect(operatorCredentialState()).toBe("valid")
  })

  it("an empty or malformed file (a stop between creation and write) is replaced, with no value in the log", () => {
    for (const content of ["", "short\n", "has spaces and is not a secret at all, no no no no\n"]) {
      writeFileSync(operatorCredentialPath(), content, { mode: 0o600 })
      expect(operatorCredentialState()).toBe("malformed")
      const logged: string[] = []
      const orig = console.error
      console.error = (...a: unknown[]) => void logged.push(a.join(" "))
      try {
        expect(ensureOperatorCredentialFile()).toBe("replaced")
      } finally {
        console.error = orig
      }
      expect(operatorCredentialState()).toBe("valid")
      expect(logged.join("\n")).not.toContain(readOperatorCredential()!)
      expect(logged.length).toBe(1)
    }
  })

  it("a missing file reports missing, and leaves no temporary file behind", () => {
    expect(operatorCredentialState()).toBe("missing")
    ensureOperatorCredentialFile()
    rotateOperatorCredentialFile()
    expect(readdirSync(home).sort()).toEqual(["operator-credential"])
  })

  it("rotation replaces the value and keeps 0600", () => {
    ensureOperatorCredentialFile()
    const before = readOperatorCredential()
    rotateOperatorCredentialFile()
    expect(readOperatorCredential()).not.toBe(before)
    expect(statSync(operatorCredentialPath()).mode & 0o777).toBe(0o600)
  })
})

describe("daemon-side store", () => {
  it("follows a rotation without a restart, and verifies nothing without a valid file", () => {
    const store = createOperatorCredentialStore()
    expect(store.configured()).toBe(false)
    ensureOperatorCredentialFile()
    const url = new URL(URL_LOCAL)
    const sign = () => operatorCredentialHeaders({ url: URL_LOCAL, method: "POST", env: {} })[OPERATOR_CREDENTIAL_HEADER]!
    const binding = { method: "POST", host: url.hostname, port: 18790, target: "/mcp", bodySha256: EMPTY_BODY_SHA256 }
    const old = sign()
    expect(store.verifyProof(old, binding)).toBe(true)
    rotateOperatorCredentialFile()
    expect(store.verifyProof(old, binding)).toBe(false)
    expect(store.verifyProof(sign(), binding)).toBe(true)
    writeFileSync(operatorCredentialPath(), "x\n")
    expect(store.configured()).toBe(false)
  })
})

describe("client headers", () => {
  it("send a per-request proof, never the secret nor its hash", () => {
    ensureOperatorCredentialFile()
    const secret = readOperatorCredential()!
    const value = operatorCredentialHeaders({ url: URL_LOCAL, method: "POST", body: "{}", env: {} })[OPERATOR_CREDENTIAL_HEADER]!
    expect(value).toMatch(/^v1\.\d+\.[0-9a-f]{64}$/)
    expect(value).not.toContain(secret)
    expect(value).not.toContain(keyOfSecret(secret).toString("hex"))
    expect(value).not.toContain(keyOfSecret(secret).toString("base64url"))
  })

  it("send nothing from a daemon session, for a caller-session URL, for a remote host, for an unhashable body, or with no readable file", () => {
    expect(operatorCredentialHeaders({ url: URL_LOCAL, env: {} })).toEqual({})
    ensureOperatorCredentialFile()
    expect(operatorCredentialHeaders({ url: URL_LOCAL, env: { AGENTPROTO_SESSION_ID: "s1" } })).toEqual({})
    expect(operatorCredentialHeaders({ url: `${URL_LOCAL}?callerSessionId=s1`, env: {} })).toEqual({})
    expect(operatorCredentialHeaders({ url: "http://127.0.0.1:1/mcp/caller/s1", env: {} })).toEqual({})
    expect(operatorCredentialHeaders({ url: "https://example.com/mcp", env: {} })).toEqual({})
    expect(operatorCredentialHeaders({ url: URL_LOCAL, env: {}, body: new ReadableStream() as never })).toEqual({})
    expect(urlNamesCallerSession(URL_LOCAL)).toBe(false)
    expect(Object.keys(operatorCredentialHeaders({ url: URL_LOCAL, env: {} }))).toEqual([OPERATOR_CREDENTIAL_HEADER])
  })
})
