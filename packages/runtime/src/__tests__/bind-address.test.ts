import { describe, expect, it } from "vitest"
import { isLoopbackBindAddress, nonLoopbackBindAuthError } from "../http/bind-address.js"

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

