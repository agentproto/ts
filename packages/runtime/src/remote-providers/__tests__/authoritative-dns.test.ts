/**
 * A public resolver asked about a name before it is published caches the "no",
 * so a new quick tunnel is looked up at its zone's own server first.
 */

import { describe, expect, it } from "vitest"

import { authoritativeFirst } from "../authoritative-dns.js"
import type { PublicDns } from "../dns-resolver.js"

const NAME = "fresh-name.trycloudflare.com"

const dnsError = (code: string) => Object.assign(new Error(code), { code })

function build(authority: () => Promise<string[]>) {
  const publicQueries: string[] = []
  const fallback: PublicDns = {
    resolve: async hostname => {
      publicQueries.push(hostname)
      return { kind: "answer", addresses: ["192.0.2.99"] }
    },
    pinnedFetch: () => async () => {
      throw new Error("not used")
    },
    systemLookup: async () => [],
  }
  const asked: Array<{ server: string; name: string }> = []
  const dns = authoritativeFirst(fallback, () => {
    let server = "system"
    return {
      setServers: servers => {
        server = servers[0]!
      },
      resolveNs: async zone => (zone === "trycloudflare.com" ? ["ns.example.net"] : []),
      resolve4: async name => {
        if (name === "ns.example.net") return ["192.0.2.53"]
        asked.push({ server, name })
        return authority()
      },
    }
  })
  return { dns, asked, publicQueries }
}

describe("authoritativeFirst", () => {
  it("answers from the zone's server without asking a public resolver", async () => {
    const { dns, asked, publicQueries } = build(async () => ["192.0.2.10"])

    await expect(dns.resolve(NAME)).resolves.toEqual({ kind: "answer", addresses: ["192.0.2.10"] })
    expect(asked).toEqual([{ server: "192.0.2.53", name: NAME }])
    expect(publicQueries).toEqual([])
  })

  it("keeps public resolvers out while the name is not published", async () => {
    const { dns, publicQueries } = build(async () => {
      throw dnsError("ENOTFOUND")
    })

    await expect(dns.resolve(NAME)).resolves.toEqual({ kind: "no-answer" })
    expect(publicQueries).toEqual([])
  })

  it("falls back to the public resolvers when the zone's server cannot be asked", async () => {
    const { dns, publicQueries } = build(async () => {
      throw dnsError("ETIMEOUT")
    })

    await expect(dns.resolve(NAME)).resolves.toEqual({ kind: "answer", addresses: ["192.0.2.99"] })
    expect(publicQueries).toEqual([NAME])
  })
})
