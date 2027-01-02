/**
 * The official MCP registry as a library source. It is open and unchecked: anyone may list anything, so the entries it returns are
 * claims. Only the name is searched, and three characters are needed.
 */

import type { LibraryEntry, LibrarySource, LibraryTransport } from "./types.js"

export const OFFICIAL_REGISTRY_URL = "https://registry.modelcontextprotocol.io"

const PAGE_SIZE = 100
const MAX_PAGES = 3
const MIN_QUERY = 3
const CACHE_MS = 10 * 60_000

/** Services that were shut down but are still listed as active. */
const DEAD_HOSTS: readonly string[] = ["server.smithery.ai", "*.run.tools"]

/** Hosting where anyone gets a name under the domain: owning the name says nothing about the owner. */
const SHARED_SUFFIXES: ReadonlySet<string> = new Set([
  "vercel.app", "workers.dev", "pages.dev", "netlify.app", "herokuapp.com", "github.io", "onrender.com", "fly.dev", "railway.app",
  "azurewebsites.net", "run.app", "web.app", "firebaseapp.com", "amazonaws.com", "cloudfront.net", "ngrok.io", "ngrok-free.app",
  "trycloudflare.com", "repl.co", "replit.app", "glitch.me", "deno.dev", "val.run", "supabase.co", "appspot.com", "streamlit.app",
  "gitpod.io", "loca.lt", "up.railway.app", "koyeb.app", "northflank.app", "modal.run", "hf.space", "vercel.dev",
])

/** `com.br`, `co.uk`, `org.au`…: a country's own commons, not a domain somebody owns. */
const isPublicSuffix = (domain: string): boolean => {
  const labels = domain.split(".")
  if (labels.length < 2) return true
  const [first, second] = labels as [string, string]
  return labels.length === 2 && second.length === 2 && ["com", "co", "org", "net", "gov", "edu", "ac", "or", "ne", "go"].includes(first)
}

/** Printable ASCII with no shell metacharacter (`$ ; | ( ) ' " < > \` backtick, space, braces, backslash). `&` stays: it is legitimate in a query. */
const SAFE_ADDRESS = /^https:\/\/[A-Za-z0-9._~:/?#\[\]@!&*+,=%-]+$/

function isDeadHost(host: string): boolean {
  return DEAD_HOSTS.some(d => (d.startsWith("*.") ? host.endsWith(d.slice(1)) : host === d))
}

/** `com.notion/mcp` is published by `notion.com`; `io.github.someone/x` by a GitHub account. */
export function publisherOf(name: string): { publisher: string; domain?: string } {
  const space = name.includes("/") ? name.slice(0, name.indexOf("/")) : name
  const labels = space.split(".").filter(Boolean)
  if (labels[0] === "io" && labels[1] === "github" && labels.length > 2) return { publisher: `github.com/${labels.slice(2).join(".")}` }
  const domain = [...labels].reverse().join(".")
  return { publisher: domain || name, ...(labels.length >= 2 ? { domain } : {}) }
}

/**
 * Whether the whole published name, turned around, is the address's host or a parent of it. Comparing only the last two words would
 * take `vercel.app` or `com.br` for a publisher.
 */
export function isPublisherConfirmed(name: string, host: string): boolean {
  const { domain } = publisherOf(name)
  if (!domain || SHARED_SUFFIXES.has(domain) || isPublicSuffix(domain)) return false
  return host === domain || host.endsWith(`.${domain}`)
}

interface RegistryRemote { type?: string; url?: string; headers?: Array<{ isRequired?: boolean }> }
interface RegistryServer { name?: string; title?: string; description?: string; remotes?: RegistryRemote[] }
interface RegistryItem { server?: RegistryServer; _meta?: Record<string, { status?: string } | undefined> }
interface RegistryPage { servers?: RegistryItem[]; metadata?: { nextCursor?: string } }

function transportOf(type: string | undefined): LibraryTransport | undefined {
  return type === "streamable-http" ? "http" : type === "sse" ? "sse" : undefined
}

/** The entry for a listing, or nothing when it is inactive or has no usable https address. */
export function entryOf(item: RegistryItem, source = "official-registry"): LibraryEntry | undefined {
  const server = item.server
  const status = item._meta?.["io.modelcontextprotocol.registry/official"]?.status
  if (!server?.name || (status !== undefined && status !== "active")) return undefined
  for (const remote of server.remotes ?? []) {
    const transport = transportOf(remote.type)
    if (!transport || !remote.url || remote.url.includes("{")) continue
    // Anyone can list anything: an address must be a plain https address with nothing a shell would act on if it were pasted.
    if (!SAFE_ADDRESS.test(remote.url)) continue
    let url: URL
    try { url = new URL(remote.url) } catch { continue }
    if (url.protocol !== "https:" || url.username || url.password || isDeadHost(url.hostname.toLowerCase())) continue
    const host = url.hostname.toLowerCase()
    return {
      source,
      name: server.name,
      ...(server.title ? { title: server.title } : {}),
      description: server.description ?? "",
      url: url.href,
      transport,
      publisher: publisherOf(server.name).publisher,
      publisherConfirmed: isPublisherConfirmed(server.name, host),
      needsHeader: (remote.headers ?? []).some(h => h.isRequired === true),
    }
  }
  return undefined
}

export interface OfficialRegistryOptions {
  baseUrl?: string
  fetch?: typeof fetch
  now?: () => number
}

export function officialRegistry(options: OfficialRegistryOptions = {}): LibrarySource {
  const base = options.baseUrl ?? OFFICIAL_REGISTRY_URL
  const doFetch = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const cache = new Map<string, { at: number; entries: LibraryEntry[] }>()
  return {
    id: "official-registry",
    async search(query, signal) {
      const q = query.trim()
      if (q.length < MIN_QUERY) return []
      const key = q.toLowerCase()
      const hit = cache.get(key)
      if (hit && now() - hit.at < CACHE_MS) return hit.entries
      const entries: LibraryEntry[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_PAGES; page++) {
        const params = new URLSearchParams({ search: q, version: "latest", limit: String(PAGE_SIZE) })
        if (cursor) params.set("cursor", cursor)
        const res = await doFetch(`${base}/v0.1/servers?${params}`, { signal, headers: { accept: "application/json" }, redirect: "error" })
        if (!res.ok) throw new Error(`the registry answered ${res.status}`)
        const body = (await res.json()) as RegistryPage
        for (const item of body.servers ?? []) {
          const entry = entryOf(item)
          if (entry) entries.push(entry)
        }
        cursor = body.metadata?.nextCursor
        if (!cursor) break
      }
      cache.set(key, { at: now(), entries })
      return entries
    },
  }
}
