import { connect, createServer } from "node:net"
import type { AddressInfo } from "node:net"
import { describe, expect, it } from "vitest"
import { errMsg } from "../errors.js"

describe("errMsg", () => {
  it("formats an AggregateError with an empty message from its code and child errors", () => {
    const err = new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED ::1:4321"), {
          code: "ECONNREFUSED",
          syscall: "connect",
          address: "::1",
          port: 4321,
        }),
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4321"), {
          code: "ECONNREFUSED",
          syscall: "connect",
          address: "127.0.0.1",
          port: 4321,
        }),
      ],
      "",
    )
    const msg = errMsg(err)
    expect(msg).toContain("AggregateError")
    expect(msg).toContain("ECONNREFUSED")
    expect(msg).toContain("errors=ECONNREFUSED,ECONNREFUSED")
    expect(msg).toContain("::1:4321")
    expect(msg).toContain("127.0.0.1:4321")
  })

  it("includes name, code, syscall and address:port when the message is empty", () => {
    const err = Object.assign(new Error(""), {
      name: "CustomDialError",
      code: "EAI_AGAIN",
      syscall: "getaddrinfo",
      address: "broker.invalid",
      port: 443,
    })
    const msg = errMsg(err)
    expect(msg).toContain("CustomDialError")
    expect(msg).toContain("code=EAI_AGAIN")
    expect(msg).toContain("syscall=getaddrinfo")
    expect(msg).toContain("broker.invalid:443")
  })

  it("falls back to the error name or String(err) for other empty-message values", () => {
    expect(errMsg(new TypeError(""))).toBe("TypeError")
    expect(errMsg("plain failure")).toBe("plain failure")
    expect(errMsg(42)).toBe("42")
  })

  it("leaves ordinary non-empty error messages unchanged", () => {
    expect(errMsg(new Error("boom"))).toBe("boom")
    expect(errMsg(Object.assign(new Error("boom"), { code: "EIO" }))).toBe("boom")
  })

  it("returns a non-empty ECONNREFUSED description for a closed local port", async () => {
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as AddressInfo).port
    await new Promise<void>(resolve => server.close(() => resolve()))
    const err = await new Promise<unknown>(resolve => {
      const socket = connect({ host: "localhost", port })
      socket.once("error", resolve)
    })
    const msg = errMsg(err)
    expect(msg).not.toBe("")
    expect(msg).toContain("ECONNREFUSED")
    expect(msg).toContain(String(port))
  })
})
