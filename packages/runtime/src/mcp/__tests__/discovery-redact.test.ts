import { describe, expect, it } from "vitest"
import { redactArgs, redactDiscoveredMcp, redactImportedMcp, redactUrl } from "../discovery/redact.js"

const SECRET = "fixture-secret-value-do-not-leak"

describe("redactArgs", () => {
  it("redacts sensitive flags, env flags, headers and bare assignments", () => {
    const args = [
      "--token",
      SECRET,
      "--api-key=another-secret",
      "-e",
      `FIXTURE_TOKEN=${SECRET}`,
      "--env",
      `MODE=${SECRET}`,
      `--env=OTHER=${SECRET}`,
      `BARE_TOKEN=${SECRET}`,
      "--header",
      `Authorization: Bearer ${SECRET}`,
      "-H",
      `X-Fake: ${SECRET}`,
      `--header=Cookie: session=${SECRET}`,
      `-HX-Token: ${SECRET}`,
      "plain-arg",
    ]
    const out = redactArgs(args)
    expect(out.join(" ")).not.toContain(SECRET)
    expect(out).toEqual([
      "--token",
      "[redacted]",
      "--api-key=[redacted]",
      "-e",
      "FIXTURE_TOKEN=[redacted]",
      "--env",
      "MODE=[redacted]",
      "--env=OTHER=[redacted]",
      "BARE_TOKEN=[redacted]",
      "--header",
      "Authorization: [redacted]",
      "-H",
      "X-Fake: [redacted]",
      "--header=Cookie: [redacted]",
      "-HX-Token: [redacted]",
      "plain-arg",
    ])
  })

  it("redacts -eNAME=value without a space", () => {
    expect(redactArgs(["-eAPI_TOKEN=secret", "-ePLAIN=ok"])).toEqual([
      "-eAPI_TOKEN=[redacted]",
      "-ePLAIN=[redacted]",
    ])
  })

  it("redacts --token value", () => {
    expect(redactArgs(["--token", "secret", "--other", "ok"])).toEqual([
      "--token",
      "[redacted]",
      "--other",
      "ok",
    ])
  })

  it("redacts URL arguments and token-shaped values", () => {
    const out = redactArgs([
      `https://user:${SECRET}@mcp.example.test/path?token=${SECRET}`,
      `ghp_${"a".repeat(24)}`,
    ])
    expect(out.join(" ")).not.toContain(SECRET)
    expect(out.join(" ")).not.toContain("ghp_")
    expect(out[0]).toContain("https://mcp.example.test/path")
  })
})

describe("redactUrl", () => {
  it("masks userinfo, sensitive query params, path secrets and fragments", () => {
    const urls = [
      `https://user:${SECRET}@mcp.example.test/mcp?token=${SECRET}&keep=1`,
      `https://mcp.example.test/token/${SECRET}/mcp`,
      `https://mcp.example.test/mcp/key=${SECRET}`,
      `https://mcp.example.test/mcp/${SECRET}`,
      `https://mcp.example.test/mcp#access_token=${SECRET}`,
      `https://mcp.example.test/mcp?key=${SECRET}`,
    ]
    for (const url of urls) {
      const out = redactUrl(url)
      expect(out).not.toContain(SECRET)
      expect(decodeURIComponent(out)).toContain("[redacted]")
    }
    expect(redactUrl("https://mcp.example.test/mcp?keep=1")).toBe("https://mcp.example.test/mcp?keep=1")
  })

  it("hides secrets in unparseable URL-like strings", () => {
    const bad = `https://[bad?token=${SECRET}`
    const out = redactUrl(bad)
    expect(out).not.toContain(SECRET)
    expect(out).toContain("[redacted]")
  })
})

describe("redactDiscoveredMcp / redactImportedMcp", () => {
  const mcp = {
    id: "cursor:global:demo",
    source: "cursor",
    scope: "global",
    name: "demo",
    type: "stdio" as const,
    command: "npx",
    args: ["-y", "demo-mcp", "-e", `TOKEN=${SECRET}`],
    env: { TOKEN: SECRET, PLAIN: "visible" },
    headers: { Authorization: `Bearer ${SECRET}` },
    url: `https://mcp.example.test/demo?token=${SECRET}`,
  }

  it("redacts path secrets in unparseable URLs", () => {
    const out = redactUrl("https://exa mple.test/hooks/sk-FAKESECRET-PATH-ONLY-1234567890abcd/ok")
    expect(out).not.toContain("sk-FAKESECRET-PATH-ONLY-1234567890abcd")
    expect(out).toContain("/hooks/")
    expect(out).toContain("/ok")
  })

  it("redacts every outward field without mutating the raw entry", () => {
    const out = redactDiscoveredMcp(mcp)
    expect(JSON.stringify(out)).not.toContain(SECRET)
    expect(out.env).toEqual({ TOKEN: "[redacted]", PLAIN: "[redacted]" })
    expect(out.headers).toEqual({ Authorization: "[redacted]" })
    expect(mcp.env.TOKEN).toBe(SECRET)
    expect(mcp.args[3]).toBe(`TOKEN=${SECRET}`)
  })

  it("redacts an imported entry snapshot and keeps the raw snapshot intact", () => {
    const entry = { id: mcp.id, alias: "demo", addedAt: "2026-01-01T00:00:00.000Z", snapshot: mcp }
    const out = redactImportedMcp(entry)
    expect(JSON.stringify(out)).not.toContain(SECRET)
    expect(out.alias).toBe("demo")
    expect(entry.snapshot.args[3]).toBe(`TOKEN=${SECRET}`)
  })
})
