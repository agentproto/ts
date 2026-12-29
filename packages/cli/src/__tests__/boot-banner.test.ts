import { describe, expect, it } from "vitest"
import {
  bootBannerColors,
  printBootBanner,
  resolveSessionTokenMode,
  type BootBannerOptions,
} from "../util/boot-banner.js"

function render(
  overrides: Partial<BootBannerOptions> & { color?: boolean } = {},
): string {
  const { color = false, ...opts } = overrides
  const chunks: string[] = []
  printBootBanner(
    {
      url: "http://127.0.0.1:18790",
      bind: "127.0.0.1",
      workspace: "/tmp/example-workspace",
      ptyStatus: { state: "ok" },
      sessionTokens: "shadow",
      ...opts,
    },
    {
      write: chunk => {
        chunks.push(chunk)
      },
      colors: bootBannerColors(color),
    },
  )
  return chunks.join("")
}

describe("printBootBanner auth exposure", () => {
  it.each(["127.0.0.1", "127.8.9.10", "localhost", "::1", "[::1]"])(
    "labels an open %s bind as loopback only, not a bare open",
    bind => {
      const out = render({ bind })
      expect(out).toContain("open — loopback only")
      expect(out).not.toContain("open (no token set)")
      expect(out).not.toContain("EXPOSED")
    },
  )

  it("classifies exposure from the resolved bind, not from the URL", () => {
    const out = render({ url: "http://0.0.0.0:18790", bind: "127.0.0.1" })
    expect(out).toContain("open — loopback only")
    expect(out).not.toContain("EXPOSED")
  })

  it("marks a non-loopback bind without a token EXPOSED in red", () => {
    const out = render({ bind: "0.0.0.0", color: true })
    expect(out).toContain("\x1b[31mEXPOSED\x1b[0m")
    expect(out).not.toContain("loopback only")
    expect(out).not.toContain("bearer")
  })

  it("still exposes the warning text when colors are off", () => {
    const out = render({ bind: "192.168.1.10" })
    expect(out).toContain("EXPOSED")
    expect(out).not.toContain("\x1b[")
    expect(out).not.toContain("loopback only")
  })

  it("shows bearer auth when a daemon token is set, even off loopback", () => {
    const out = render({ bind: "0.0.0.0", authGated: true })
    expect(out).toContain("bearer")
    expect(out).not.toContain("EXPOSED")
    expect(out).not.toContain("open — loopback only")
  })
})

describe("printBootBanner identity and mode", () => {
  it.each([
    ["shadow", /shadow/],
    ["enforce", /enforce/],
    ["off", /off/],
  ] as const)("shows the resolved identity sessionTokens mode %s", (mode, pattern) => {
    const out = render({ sessionTokens: mode })
    expect(out).toContain("identity")
    expect(out).toMatch(pattern)
  })

  it("keeps the shadow label observational", () => {
    const out = render({ sessionTokens: "shadow" })
    expect(out).toContain("shadow")
    expect(out).toContain("observe only")
  })

  it("defaults an omitted mode to shadow", () => {
    const out = render({ sessionTokens: undefined })
    expect(out).toContain("identity")
    expect(out).toContain("shadow")
  })

  it("resolves absent and invalid modes to shadow", () => {
    expect(resolveSessionTokenMode(undefined)).toBe("shadow")
    expect(resolveSessionTokenMode("bogus")).toBe("shadow")
    expect(resolveSessionTokenMode("off")).toBe("off")
    expect(resolveSessionTokenMode("enforce")).toBe("enforce")
  })

  it("shows tunnel mode and its e2e tag", () => {
    const url = "wss://example.com/api/v1/agentproto/tunnel"
    const out = render({ connect: url, e2e: true })
    expect(out).toContain(`tunnel → ${url}`)
    expect(out).toContain("e2e")
  })

  it("shows local-only when no tunnel is configured", () => {
    const out = render()
    expect(out).toContain("local-only")
    expect(out).not.toContain("tunnel")
  })
})

describe("printBootBanner PTY status", () => {
  it.each([
    [{ state: "not_installed", error: "Cannot find package 'node-pty'" }, "node-pty not installed"],
    [{ state: "broken", error: "incompatible architecture" }, "node-pty failed to load: incompatible architecture"],
  ] as const)("shows why PTY support is disabled for %j", (ptyStatus, detail) => {
    expect(render({ ptyStatus })).toContain(`disabled (${detail})`)
  })
})
