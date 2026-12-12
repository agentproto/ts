import { describe, expect, it } from "vitest"
import { classifyAccessProbe, shouldRelogin, sshProbeArgs } from "../commands/_access-health.js"

describe("sshProbeArgs", () => {
  it("builds a non-interactive probe that cannot hang on a password prompt", () => {
    expect(sshProbeArgs("ctl", 20)).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=20",
      "ctl",
      "true",
    ])
  })

  it("rejects an empty host", () => {
    expect(() => sshProbeArgs("   ")).toThrow(/required/)
  })
})

describe("classifyAccessProbe", () => {
  it("ok on a clean exit", () => {
    expect(classifyAccessProbe({ status: 0, timedOut: false })).toBe("ok")
  })

  it("auth_expired when the client reports an Access/login problem", () => {
    expect(classifyAccessProbe({ status: 255, timedOut: false, stderr: "cloudflared access: login required" })).toBe("auth_expired")
    expect(classifyAccessProbe({ status: 255, timedOut: false, stderr: "Permission denied (publickey)" })).toBe("auth_expired")
  })

  it("unreachable for a timeout or a connection-level failure even if 'login' is mentioned", () => {
    expect(classifyAccessProbe({ status: null, timedOut: true, stderr: "ssh: connect to host" })).toBe("unreachable")
    expect(
      classifyAccessProbe({ status: 255, timedOut: false, stderr: "connect to host app.example.com port 22: Connection refused" }),
    ).toBe("unreachable")
  })

  it("defaults an unexplained failure to auth_expired (a relogin retry is cheap)", () => {
    expect(classifyAccessProbe({ status: 1, timedOut: false, stderr: "something odd" })).toBe("auth_expired")
  })

  it("only auth_expired calls for a relogin", () => {
    expect(shouldRelogin("auth_expired")).toBe(true)
    expect(shouldRelogin("unreachable")).toBe(false)
    expect(shouldRelogin("ok")).toBe(false)
  })
})
