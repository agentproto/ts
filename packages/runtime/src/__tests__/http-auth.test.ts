/**
 * Direct tests for http-auth.ts (bearer helpers moved verbatim out of
 * http-server.ts), plus a check that http-server.ts still re-exports them.
 */
import { describe, it, expect } from "vitest"
import { createHash } from "node:crypto"

import * as server from "../http/http-server.js"
import { bearerFromHeader, bearerTokenMatches } from "../http/http-auth.js"

describe("http-server re-exports", () => {
  it("re-exports the moved helpers unchanged", () => {
    expect(server.bearerTokenMatches).toBe(bearerTokenMatches)
    expect(server.bearerFromHeader).toBe(bearerFromHeader)
  })
})

describe("bearerFromHeader", () => {
  it("strips the Bearer prefix", () => {
    expect(bearerFromHeader("Bearer abc")).toBe("abc")
  })
  it("returns undefined without the prefix", () => {
    expect(bearerFromHeader(undefined)).toBeUndefined()
    expect(bearerFromHeader("Basic abc")).toBeUndefined()
    expect(bearerFromHeader("bearer abc")).toBeUndefined()
  })
})

describe("bearerTokenMatches", () => {
  it("never matches in mode none or without a presented token", () => {
    expect(bearerTokenMatches({ mode: "none", token: "t" }, "t")).toBe(false)
    expect(bearerTokenMatches({ mode: "bearer", token: "t" }, undefined)).toBe(false)
    expect(bearerTokenMatches({ mode: "bearer", token: "t" }, "")).toBe(false)
  })
  it("compares against the plain token when set", () => {
    expect(bearerTokenMatches({ mode: "bearer", token: "secret" }, "secret")).toBe(true)
    expect(bearerTokenMatches({ mode: "bearer", token: "secret" }, "other")).toBe(false)
  })
  it("compares the sha256 against tokenHash when no token is set", () => {
    const tokenHash = createHash("sha256").update("secret").digest("hex")
    expect(bearerTokenMatches({ mode: "bearer", tokenHash }, "secret")).toBe(true)
    expect(bearerTokenMatches({ mode: "bearer", tokenHash }, "other")).toBe(false)
    expect(bearerTokenMatches({ mode: "bearer" }, "secret")).toBe(false)
  })
})
