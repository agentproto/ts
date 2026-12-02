import { describe, expect, it } from "vitest"
import { pageMode } from "../lib/host"
import { proxyRoute, scopePrefix } from "../lib/route"

const FP = "a1b2c3d4e5f607189c3e5d7f1a2b4c6d"
const daemon = pageMode(`${FP}.agentproto.cloud`)
const preview = pageMode("agentproto-pair-page.example.workers.dev")

describe("proxyRoute", () => {
  it("maps an in-scope request to the daemon with the scope prefix stripped", () => {
    expect(proxyRoute(`/d/${FP}/apps/@agentproto/app/ui/`, FP, daemon)).toEqual({
      kind: "scope",
      daemonPath: "/apps/@agentproto/app/ui/",
    })
    expect(proxyRoute(`/d/${FP}/inbound/sentinel-0000`, FP, daemon)).toEqual({
      kind: "scope",
      daemonPath: "/inbound/sentinel-0000",
    })
    // The scope root itself: sw.ts redirects navigations to the Control
    // Center before this decision ever proxies it.
    expect(proxyRoute(`/d/${FP}/`, FP, daemon)).toEqual({ kind: "scope", daemonPath: "/" })
  })

  it("proxies an out-of-scope daemon route verbatim on a daemon origin, any method's URL", () => {
    expect(proxyRoute("/inbound/sentinel-0000", FP, daemon)).toEqual({
      kind: "root",
      daemonPath: "/inbound/sentinel-0000",
    })
    expect(proxyRoute("/api/voice/open", FP, daemon)).toEqual({
      kind: "root",
      daemonPath: "/api/voice/open",
    })
    expect(proxyRoute("/mcp", FP, daemon)).toEqual({ kind: "root", daemonPath: "/mcp" })
    expect(proxyRoute("/", FP, daemon)).toEqual({ kind: "root", daemonPath: "/" })
  })

  it("never proxies the edge bundle or the pairing pages", () => {
    for (const p of [
      "/pair-sw.js",
      "/pair",
      "/pair/",
      "/assets/app-abc123.js",
      "/assets/app-abc123.css",
      "/manifest.webmanifest",
      "/.well-known/agentproto-pair-page.json",
      "/icon.svg",
      "/icon-192.png",
      "/icon-512.png",
    ]) {
      expect(proxyRoute(p, FP, daemon), p).toEqual({ kind: "network" })
    }
  })

  it("never proxies the status pages of any pairing (under /d/, outside the scope)", () => {
    expect(proxyRoute(`/d/${FP}`, FP, daemon)).toEqual({ kind: "network" })
    expect(proxyRoute("/d/0123456789abcdef0123456789abcdef", FP, daemon)).toEqual({ kind: "network" })
    expect(proxyRoute("/d", FP, daemon)).toEqual({ kind: "network" })
    expect(proxyRoute("/d/", FP, daemon)).toEqual({ kind: "network" })
  })

  it("keeps the old scope-only behaviour on a preview origin: out of scope stays network", () => {
    for (const p of ["/inbound/sentinel-0000", "/api/voice/open", "/", "/mcp", `/d/${FP}`]) {
      expect(proxyRoute(p, FP, preview), p).toEqual({ kind: "network" })
    }
    // …while the scope's own requests are proxied there too.
    expect(proxyRoute(`/d/${FP}/sessions`, FP, preview)).toEqual({
      kind: "scope",
      daemonPath: "/sessions",
    })
  })

  it("builds the scope prefix the way sw.ts sliced it", () => {
    expect(scopePrefix(FP)).toBe(`/d/${FP}`)
    expect(`/d/${FP}/apps/x`.startsWith(`${scopePrefix(FP)}/`)).toBe(true)
  })
})
