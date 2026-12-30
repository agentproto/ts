/**
 * {@link PublicDns} that asks the zone's own name server before any public
 * resolver.
 *
 * For a name published seconds or minutes after it is announced (a quick
 * tunnel), asking a public resolver early is harmful: it caches the "no" for
 * the zone's negative TTL, and whoever shares that resolver cannot open the URL
 * until it expires. The zone's server has no such cache. The public resolvers
 * are used only when it cannot be asked (outbound port 53 closed).
 */

import { Resolver } from "node:dns/promises"

import type { DohResult, PublicDns } from "./dns-resolver.js"

export interface ZoneResolver {
  setServers(servers: readonly string[]): void
  resolveNs(zone: string): Promise<string[]>
  resolve4(name: string): Promise<string[]>
}

const QUERY_TIMEOUT_MS = 2_000

const isNoRecord = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException).code
  return code === "ENOTFOUND" || code === "ENODATA"
}

async function zoneServer(hostname: string, resolver: ZoneResolver): Promise<string | undefined> {
  try {
    const [name] = await resolver.resolveNs(hostname.slice(hostname.indexOf(".") + 1))
    return name ? (await resolver.resolve4(name))[0] : undefined
  } catch {
    return undefined
  }
}

export function authoritativeFirst(
  dns: PublicDns,
  makeResolver: () => ZoneResolver = () => new Resolver({ timeout: QUERY_TIMEOUT_MS, tries: 1 }),
): PublicDns {
  const resolve = async (hostname: string): Promise<DohResult> => {
    const server = await zoneServer(hostname, makeResolver())
    if (!server) return dns.resolve(hostname)
    const authority = makeResolver()
    authority.setServers([server])
    try {
      return { kind: "answer", addresses: await authority.resolve4(hostname) }
    } catch (err) {
      return isNoRecord(err) ? { kind: "no-answer" } : dns.resolve(hostname)
    }
  }
  return {
    resolve,
    pinnedFetch: (hostname, address) => dns.pinnedFetch(hostname, address),
    systemLookup: hostname => dns.systemLookup(hostname),
  }
}
