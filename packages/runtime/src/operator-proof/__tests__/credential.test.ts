import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  ensureOperatorCredentialFile,
  operatorCredentialHeaders,
  operatorCredentialPath,
  OPERATOR_CREDENTIAL_HEADER,
  readOperatorCredential,
  rotateOperatorCredentialFile,
  urlNamesCallerSession,
} from "../client.js"
import { createOperatorCredentialStore } from "../credential.js"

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

describe("operator credential file", () => {
  it("lives under AGENTPROTO_HOME, is created 0600 and never overwritten", () => {
    const path = operatorCredentialPath()
    expect(path).toBe(join(home, "operator-credential"))
    expect(ensureOperatorCredentialFile()).toBe("created")
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const first = readFileSync(path, "utf8")
    expect(ensureOperatorCredentialFile()).toBe("exists")
    expect(readFileSync(path, "utf8")).toBe(first)
  })

  it("rotation replaces the value and keeps 0600", () => {
    ensureOperatorCredentialFile()
    const before = readOperatorCredential()
    rotateOperatorCredentialFile()
    const after = readOperatorCredential()
    expect(after).toBeDefined()
    expect(after).not.toBe(before)
    expect(statSync(operatorCredentialPath()).mode & 0o777).toBe(0o600)
  })
})

describe("daemon-side store", () => {
  it("accepts the secret, refuses anything else, and follows a rotation without a restart", () => {
    ensureOperatorCredentialFile()
    const store = createOperatorCredentialStore()
    const secret = readOperatorCredential()!
    expect(store.configured()).toBe(true)
    expect(store.verify(secret)).toBe(true)
    expect(store.verify(`${secret}x`)).toBe(false)
    expect(store.verify("")).toBe(false)
    expect(store.verify("x".repeat(1000))).toBe(false)
    rotateOperatorCredentialFile()
    expect(store.verify(secret)).toBe(false)
    expect(store.verify(readOperatorCredential()!)).toBe(true)
  })

  it("a missing or malformed file verifies nothing", () => {
    const store = createOperatorCredentialStore()
    expect(store.configured()).toBe(false)
    expect(store.verify("anything-at-all-anything-at-all-anything")).toBe(false)
    writeFileSync(operatorCredentialPath(), "short\n")
    expect(createOperatorCredentialStore().configured()).toBe(false)
  })
})

describe("client headers", () => {
  it("present the secret read at call time", () => {
    ensureOperatorCredentialFile()
    const h1 = operatorCredentialHeaders({ env: {} })
    expect(h1[OPERATOR_CREDENTIAL_HEADER]).toBe(readOperatorCredential())
    rotateOperatorCredentialFile()
    expect(operatorCredentialHeaders({ env: {} })[OPERATOR_CREDENTIAL_HEADER]).toBe(readOperatorCredential())
  })

  it("send nothing from inside a daemon session, for a caller-session URL, or with no readable file", () => {
    expect(operatorCredentialHeaders({ env: {} })).toEqual({})
    ensureOperatorCredentialFile()
    expect(operatorCredentialHeaders({ env: { AGENTPROTO_SESSION_ID: "s1" } })).toEqual({})
    expect(operatorCredentialHeaders({ env: {}, url: "http://127.0.0.1:1/mcp?callerSessionId=s1" })).toEqual({})
    expect(operatorCredentialHeaders({ env: {}, url: "http://127.0.0.1:1/mcp/caller/s1" })).toEqual({})
    expect(urlNamesCallerSession("http://127.0.0.1:1/mcp")).toBe(false)
    expect(Object.keys(operatorCredentialHeaders({ env: {}, url: "http://127.0.0.1:1/mcp" }))).toEqual([OPERATOR_CREDENTIAL_HEADER])
  })
})
