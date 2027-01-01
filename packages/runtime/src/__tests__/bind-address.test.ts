import { describe, expect, it } from "vitest"
import { isLoopbackBindAddress, nonLoopbackBindAuthError } from "../http/bind-address.js"
import { guardedAuthReader, type AuthOptions } from "../http/http-auth.js"

describe("isLoopbackBindAddress", () => {
  it("treats loopback names and addresses as loopback", () => {
    for (const bind of [
      "127.0.0.1",
      "127.0.0.2",
      "127.255.255.255",
      "localhost",
      "localhost.",
      "LOCALHOST",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "::FFFF:127.0.0.1",
      "::ffff:127.0.0.2",
      "0:0:0:0:0:ffff:127.0.0.1",
      "::ffff:7f00:1",
    ]) {
      expect(isLoopbackBindAddress(bind), bind).toBe(true)
    }
  })

  it("treats non-loopback binds as non-loopback", () => {
    for (const bind of [
      "0.0.0.0",
      "::",
      "0:0:0:0:0:0:0:0",
      "192.168.1.5",
      "10.0.0.1",
      "172.16.0.1",
      "8.8.8.8",
      "example.com",
      "myhost.local",
      "::ffff:0.0.0.0",
      "::ffff:192.168.1.5",
      "0:0:0:0:0:ffff:0.0.0.0",
      "2001:db8::1",
    ]) {
      expect(isLoopbackBindAddress(bind), bind).toBe(false)
    }
  })
})

describe("nonLoopbackBindAuthError", () => {
  it("refuses non-loopback binds without auth and names the fix", () => {
    const err = nonLoopbackBindAuthError({
      bind: "0.0.0.0",
      authConfigured: false,
      fixCommand: "agentproto serve --auth-token <token>",
      fixConfigKey: "daemon.authToken",
    })
    expect(err).toContain("0.0.0.0")
    expect(err).toContain("without authentication")
    expect(err).toContain("agentproto serve --auth-token <token>")
    expect(err).toContain("daemon.authToken")
  })

  it("refuses each non-loopback address family without auth", () => {
    for (const bind of ["0.0.0.0", "::", "192.168.1.5", "myhost.local", "::ffff:192.168.1.5"]) {
      const err = nonLoopbackBindAuthError({
        bind,
        authConfigured: false,
        fixCommand: "agentproto serve --auth-token <token>",
        fixConfigKey: "daemon.authToken",
      })
      expect(err, bind).toContain(bind)
    }
  })

  it("accepts non-loopback binds when auth is configured", () => {
    expect(
      nonLoopbackBindAuthError({
        bind: "0.0.0.0",
        authConfigured: true,
        fixCommand: "x",
        fixConfigKey: "y",
      }),
    ).toBeUndefined()
  })

  it("accepts loopback binds without auth", () => {
    for (const bind of ["127.0.0.1", "127.0.0.2", "::1", "localhost", "::ffff:127.0.0.1"]) {
      expect(
        nonLoopbackBindAuthError({
          bind,
          authConfigured: false,
          fixCommand: "x",
          fixConfigKey: "y",
        }),
        bind,
      ).toBeUndefined()
    }
  })
})

describe("guardedAuthReader (startHttpServer's startup guard)", () => {
  it("throws on a non-loopback bind without an effective bearer credential", () => {
    for (const auth of [
      undefined,
      { mode: "none" as const, token: "t" },
      { mode: "bearer" as const },
      { mode: "bearer" as const, token: "" },
      () => ({ mode: "none" as const }),
    ]) {
      expect(() => guardedAuthReader("0.0.0.0", auth)).toThrow(/without authentication/)
    }
  })

  it("accepts a token or token hash, and loopback or default binds without one", () => {
    expect(() => guardedAuthReader("0.0.0.0", { mode: "bearer", token: "t" })).not.toThrow()
    expect(() => guardedAuthReader("0.0.0.0", { mode: "bearer", tokenHash: "h" })).not.toThrow()
    expect(() => guardedAuthReader("127.0.0.1")).not.toThrow()
    expect(guardedAuthReader(undefined)()).toEqual({ mode: "none" })
  })

  it("re-reads a getter source on every call", () => {
    let current: AuthOptions = { mode: "bearer", token: "first" }
    const read = guardedAuthReader("0.0.0.0", () => current)
    current = { mode: "bearer", token: "second" }
    expect(read().token).toBe("second")
  })
})
