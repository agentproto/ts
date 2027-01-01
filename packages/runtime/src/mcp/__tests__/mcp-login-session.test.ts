/**
 * Connecting an imported OAuth MCP without a terminal: the real
 * `loginMcpOAuth` runs against a fake OAuth server, driven only by calls and
 * a fake "browser" fetch: no TTY, no stdin, no real account.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ImportedMcpEntry, ImportedMcpsConfig } from "../imports.js"
import {
  McpLoginError,
  McpLoginSessions,
  type McpLoginProxy,
  type McpLoginStarted,
  type McpLoginView,
} from "../login-session.js"
import { mcpOAuthRef, type McpOAuthSecretIO } from "../oauth.js"
import { browserApproves, startFakeOAuthServer, type FakeOAuthServer } from "./fake-oauth-server.js"

function memoryIO(): McpOAuthSecretIO & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return { data, read: async ref => data.get(ref), write: async (ref, value) => void data.set(ref, value) }
}

function entryFor(alias: string, url: string, over: Partial<ImportedMcpEntry> = {}): ImportedMcpEntry {
  return {
    id: `manual:test:${alias}`,
    alias,
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: { id: `manual:test:${alias}`, source: "workspace", scope: "manual", name: alias, type: "http", url },
    resolve: "snapshot",
    ...over,
  }
}

/** Mimics loadImportedMcps' normalize(): canonical key order and dropped empty auth scope. */
function canonicalReload(list: readonly ImportedMcpEntry[]): ImportedMcpEntry[] {
  return list.map(e => {
    const auth =
      e.auth?.type === "oauth"
        ? {
            type: "oauth" as const,
            ...(e.auth.scope ? { scope: e.auth.scope } : {}),
            ...(e.auth.authorizationParams ? { authorizationParams: e.auth.authorizationParams } : {}),
          }
        : undefined
    return {
      id: e.id,
      alias: e.alias,
      addedAt: e.addedAt,
      snapshot: e.snapshot,
      ...(e.origin ? { origin: e.origin } : {}),
      ...(e.resolve ? { resolve: e.resolve } : {}),
      ...(auth ? { auth } : {}),
      ...(e.forwardCaller ? { forwardCaller: true } : {}),
      ...(e.allowTools !== undefined ? { allowTools: e.allowTools } : {}),
    }
  })
}

const errorOf = async (p: Promise<unknown>): Promise<McpLoginError> => {
  try {
    await p
  } catch (e) {
    return e as McpLoginError
  }
  throw new Error("expected a rejection")
}

describe("McpLoginSessions", () => {
  let shop: FakeOAuthServer
  let other: FakeOAuthServer
  let io: ReturnType<typeof memoryIO>
  let entries: ImportedMcpEntry[]
  let marked: Array<{ id: string; scope: string | undefined }>
  let clock: number
  let seen: string[]
  let proxy: McpLoginProxy & { invalidated: string[] }
  let logSpies: Array<ReturnType<typeof vi.spyOn>>

  const make = (over: { ttlMs?: number } = {}): McpLoginSessions =>
    new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      markOAuth: async (id, scope) => void marked.push({ id, scope }),
      io: () => io,
      now: () => clock,
      callbackPort: 40_000 + Math.floor(Math.random() * 20_000),
      ...over,
    })

  beforeEach(async () => {
    shop = await startFakeOAuthServer()
    other = await startFakeOAuthServer({ tool: "list_orders" })
    io = memoryIO()
    entries = [entryFor("shop", shop.url), entryFor("orders", other.url)]
    marked = []
    clock = 1_000_000
    seen = []
    proxy = {
      invalidated: [],
      invalidate: async id => void proxy.invalidated.push(id),
      listTools: async alias => ({ ok: true, tools: [{ name: alias === "shop" ? "search_catalog" : "list_orders" }] }),
    }
    logSpies = (["log", "info", "warn", "error", "debug"] as const).map(m =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void seen.push(args.map(String).join(" ")))
    )
  })

  afterEach(async () => {
    for (const s of logSpies) s.mockRestore()
    await shop.close()
    await other.close()
  })

  /** Nothing a caller sees or the process logs may hold a code, a state or a token. */
  const expectNoSecrets = (server: FakeOAuthServer, authorizationUrl: string, ...views: unknown[]): void => {
    const state = new URL(authorizationUrl).searchParams.get("state")!
    const text = JSON.stringify(views) + seen.join("\n")
    expect(state.length).toBeGreaterThan(10)
    expect(text).not.toContain(state)
    for (const secret of [...server.codes, ...server.issued]) expect(text).not.toContain(secret)
  }

  it("connects through the loopback return, with no terminal", async () => {
    const sessions = make()
    const started = await sessions.start({ alias: "shop" }, { proxy })
    expect(started.status).toBe("pending")
    expect(started.authorizationUrl).toMatch(new RegExp(`^${shop.origin}/authorize\\?`))
    expect(started.loginId).not.toContain(new URL(started.authorizationUrl).searchParams.get("state")!)
    const back = await browserApproves(started.authorizationUrl)
    expect(back).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback\?/)
    const hit = fetch(back)
    const done = await sessions.complete({ loginId: started.loginId, waitMs: 10_000 })
    expect(done).toMatchObject({ alias: "shop", status: "connected", tools: ["search_catalog"], grantedScope: "catalog.read" })
    expect((await hit).status).toBe(200)
    expect(marked).toEqual([{ id: "manual:test:shop", scope: undefined }])
    expect(proxy.invalidated).toEqual(["manual:test:shop"])
    expect(JSON.parse(io.data.get(mcpOAuthRef("manual:test:shop"))!).tokens.access_token).toMatch(/^at-/)
    const { authorizationUrl: _link, instruction: _text, ...startedView } = started
    expectNoSecrets(shop, started.authorizationUrl, startedView, done)
  })

  it("connects through the pasted address, once", async () => {
    const sessions = make()
    const started = await sessions.start({ alias: "shop" }, { proxy })
    const pasted = await browserApproves(started.authorizationUrl)
    const done = await sessions.complete({ loginId: started.loginId, callbackUrl: pasted, waitMs: 10_000 })
    expect(done.status).toBe("connected")
    const replay = await errorOf(sessions.complete({ loginId: started.loginId, callbackUrl: pasted }))
    expect(replay.code).toBe("already_finished")
    expect(replay.message).not.toContain("code-")
    expectNoSecrets(shop, started.authorizationUrl, done, replay.message)
  })

  it("refuses a second paste while the first is being used", async () => {
    const sessions = make()
    const started = await sessions.start({ alias: "shop" })
    const pasted = await browserApproves(started.authorizationUrl)
    const first = sessions.complete({ loginId: started.loginId, callbackUrl: pasted, waitMs: 10_000 })
    const second = await errorOf(sessions.complete({ loginId: started.loginId, callbackUrl: pasted }))
    expect(["callback_already_submitted", "already_finished"]).toContain(second.code)
    expect((await first).status).toBe("connected")
  })

  it("fails on a wrong state, and no token is stored", async () => {
    const sessions = make()
    const started = await sessions.start({ alias: "shop" })
    const pasted = new URL(await browserApproves(started.authorizationUrl))
    pasted.searchParams.set("state", "not-the-state")
    const done = await sessions.complete({ loginId: started.loginId, callbackUrl: pasted.toString(), waitMs: 10_000 })
    expect(done.status).toBe("failed")
    expect(done.message).toMatch(/state/)
    expect(done.message).not.toContain(shop.codes[0]!)
    expect(marked).toEqual([])
    expect(JSON.parse(io.data.get(mcpOAuthRef("manual:test:shop")) ?? "{}").tokens).toBeUndefined()
    expect(shop.issued).toEqual([])
  })

  it("fails on an address that is not a callback", async () => {
    const sessions = make()
    const started = await sessions.start({ alias: "shop" })
    const done = await sessions.complete({ loginId: started.loginId, callbackUrl: "not a url", waitMs: 10_000 })
    expect(done.status).toBe("failed")
  })

  it("reports a person's refusal as denied", async () => {
    const refusing = await startFakeOAuthServer({ deny: true })
    entries.push(entryFor("refused", refusing.url))
    try {
      const sessions = make()
      const started = await sessions.start({ alias: "refused" })
      const back = await browserApproves(started.authorizationUrl)
      void fetch(back).catch(() => {})
      const done = await sessions.complete({ loginId: started.loginId, waitMs: 10_000 })
      expect(done.status).toBe("denied")
      expect(marked).toEqual([])
    } finally {
      await refusing.close()
    }
  })

  it("expires by itself, and the link stops working", async () => {
    const sessions = make()
    const started = await sessions.start({ alias: "shop" })
    const back = await browserApproves(started.authorizationUrl)
    clock += 11 * 60_000
    const done = await sessions.complete({ loginId: started.loginId, waitMs: 5_000 })
    expect(done.status).toBe("expired")
    await expect(fetch(back)).rejects.toThrow()
    const late = await errorOf(sessions.complete({ loginId: started.loginId, callbackUrl: back }))
    expect(late.code).toBe("already_finished")
    expect(shop.issued).toEqual([])
  })

  it("is cancellable, and cancelling twice is harmless", async () => {
    const sessions = make()
    const started = await sessions.start({ alias: "shop" })
    const back = await browserApproves(started.authorizationUrl)
    expect((await sessions.cancel(started.loginId)).status).toBe("cancelled")
    expect((await sessions.cancel(started.loginId)).status).toBe("cancelled")
    await expect(fetch(back)).rejects.toThrow()
    // A new connection for the same import can start afterwards.
    expect((await sessions.start({ alias: "shop" })).status).toBe("pending")
  })

  it("keeps two simultaneous connections apart", async () => {
    const sessions = make()
    const a = await sessions.start({ alias: "shop" }, { proxy })
    const b = await sessions.start({ alias: "orders" }, { proxy })
    expect(a.loginId).not.toBe(b.loginId)
    expect(new URL(a.authorizationUrl).searchParams.get("state")).not.toBe(new URL(b.authorizationUrl).searchParams.get("state"))
    const backA = await browserApproves(a.authorizationUrl)
    const backB = await browserApproves(b.authorizationUrl)
    // A's address pasted into B's connection ends B and leaves A alone.
    const mixed = await sessions.complete({ loginId: b.loginId, callbackUrl: backA, waitMs: 10_000 })
    expect(mixed.status).toBe("failed")
    const doneA = await sessions.complete({ loginId: a.loginId, callbackUrl: backA, waitMs: 10_000 })
    expect(doneA).toMatchObject({ alias: "shop", status: "connected", tools: ["search_catalog"] })
    expect(marked).toEqual([{ id: "manual:test:shop", scope: undefined }])
    expect(backB).toContain("/callback?")
  })

  it("refuses a second connection for an import that has one open, naming the first", async () => {
    const sessions = make()
    const first = await sessions.start({ alias: "shop" })
    const err = await errorOf(sessions.start({ alias: "shop" }))
    expect(err.code).toBe("login_in_progress")
    expect(err.loginId).toBe(first.loginId)
    expect(err.message).not.toContain("authorize")
  })

  it("connects both when each gets its own approval", async () => {
    const sessions = make()
    const a = await sessions.start({ alias: "shop" }, { proxy })
    const b = await sessions.start({ alias: "orders" }, { proxy })
    const [doneB, doneA] = await Promise.all([
      browserApproves(b.authorizationUrl).then(back => sessions.complete({ loginId: b.loginId, callbackUrl: back, waitMs: 10_000 })),
      browserApproves(a.authorizationUrl).then(back => sessions.complete({ loginId: a.loginId, callbackUrl: back, waitMs: 10_000 })),
    ])
    expect(doneA).toMatchObject({ alias: "shop", status: "connected", tools: ["search_catalog"] })
    expect(doneB).toMatchObject({ alias: "orders", status: "connected", tools: ["list_orders"] })
  })

  it("answers pending while the person has not acted", async () => {
    const sessions = make()
    const started = await sessions.start({ alias: "shop" })
    const view: McpLoginView = await sessions.complete({ loginId: started.loginId, waitMs: 50 })
    expect(view.status).toBe("pending")
    expect(JSON.stringify(view)).not.toContain("authorize")
  })

  it("refuses what it cannot connect", async () => {
    const sessions = make()
    expect((await errorOf(sessions.start({ alias: "nope" }))).code).toBe("unknown_import")
    expect((await errorOf(sessions.start({ alias: "" }))).code).toBe("invalid_input")
    entries.push(entryFor("local", "x", { snapshot: { id: "l", source: "workspace", scope: "m", name: "l", type: "stdio", command: "x" } }))
    expect((await errorOf(sessions.start({ alias: "local" }))).code).toBe("not_remote")
    expect((await errorOf(sessions.complete({ loginId: "missing" }))).code).toBe("unknown_login")
    expect((await errorOf(sessions.cancel("missing"))).code).toBe("unknown_login")
    const noStore = new McpLoginSessions({ load: async () => ({ version: 1, imports: entries }), io: () => undefined })
    expect((await errorOf(noStore.start({ alias: "shop" }))).code).toBe("no_secret_store")
  })

  it("reports a server that cannot be reached as a failed start, leaving nothing open", async () => {
    entries.push(entryFor("dead", "http://127.0.0.1:9/mcp"))
    const sessions = make()
    const err = await errorOf(sessions.start({ alias: "dead" }))
    expect(err.code).toBe("start_failed")
    expect(sessions.list()).toEqual([])
  })

  it("keeps the authorization link out of every later answer", async () => {
    const sessions = make()
    const started: McpLoginStarted = await sessions.start({ alias: "shop" }, { proxy })
    const back = await browserApproves(started.authorizationUrl)
    const done = await sessions.complete({ loginId: started.loginId, callbackUrl: back, waitMs: 10_000 })
    expect(JSON.stringify([done, sessions.list()])).not.toContain(started.authorizationUrl)
    expect(JSON.stringify([done, sessions.list()])).not.toContain("127.0.0.1")
  })

  it("creates and connects an unknown https MCP in one start when url is provided", async () => {
    const seenUrls: string[] = []
    const sessions2 = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => { entries = config.imports },
      markOAuth: async (id, scope) => void marked.push({ id, scope }),
      io: () => io,
      now: () => clock,
      callbackPort: 40_000 + Math.floor(Math.random() * 20_000),
      login: async opts => {
        seenUrls.push(opts.serverUrl)
        const { loginMcpOAuth } = await import("../oauth.js")
        return loginMcpOAuth({ ...opts, serverUrl: shop.url })
      },
    })
    const started = await sessions2.start(
      { alias: "newshop", url: "https://shop.example.com/mcp", scope: "catalog.read", allowTools: ["search_*"], authorizationParams: { prompt: "consent" } },
      { proxy }
    )
    expect(started.status).toBe("pending")
    const created = entries.find(e => e.alias === "newshop")
    expect(created?.snapshot.url).toBe("https://shop.example.com/mcp")
    expect(created?.auth).toMatchObject({ type: "oauth", scope: "catalog.read", authorizationParams: { prompt: "consent" } })
    expect(created?.allowTools).toEqual(["search_*"])
    expect(created?.origin?.kind).toBe("manual")
    const pasted = await browserApproves(started.authorizationUrl)
    const done = await sessions2.complete({ loginId: started.loginId, callbackUrl: pasted, waitMs: 10_000 })
    expect(done.status).toBe("connected")
    expect(seenUrls[0]).toBe("https://shop.example.com/mcp")
  })

  it("refuses a url that is not https", async () => {
    const sessions = make()
    const err = await errorOf(sessions.start({ alias: "x", url: "http://shop.example.com/mcp" }))
    expect(err.code).toBe("invalid_input")
    expect(err.message).toMatch(/https/)
  })

  it("refuses a url when the alias is already taken by another import", async () => {
    const sessions = make()
    const err = await errorOf(sessions.start({ alias: "shop", url: "https://other.example.com/mcp" }))
    expect(err.code).toBe("invalid_input")
    expect(err.message).toMatch(/already exists/)
  })

  it("passes an own client through to the OAuth login", async () => {
    let seenOpts: Record<string, unknown> | undefined
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      callbackPort: 40_000 + Math.floor(Math.random() * 20_000),
      login: async opts => {
        seenOpts = opts as unknown as Record<string, unknown>
        const { loginMcpOAuth } = await import("../oauth.js")
        return loginMcpOAuth({ ...opts, serverUrl: shop.url })
      },
    })
    const started = await sessions.start({ alias: "shop", scope: "catalog.read", client: { clientId: "cid", clientSecret: "sec" } })
    const back = await browserApproves(started.authorizationUrl)
    await sessions.complete({ loginId: started.loginId, callbackUrl: back, waitMs: 10_000 })
    expect(seenOpts?.clientId).toBe("cid")
    expect(seenOpts?.clientSecret).toBe("sec")
  })

  it("rejects invalid aliases for url-created imports", async () => {
    const sessions = make()
    const err = await errorOf(sessions.start({ alias: "bad name", url: "https://shop.example.com/mcp" }))
    expect(err).toMatchObject({ code: "invalid_input" })
    expect(entries.find(e => e.alias === "bad name")).toBeUndefined()
  })

  it("rejects urls with embedded secrets before persisting", async () => {
    const sessions = make()
    const err = await errorOf(sessions.start({ alias: "newshop", url: "https://shop.example.com/mcp?token=secret123" }))
    expect(err).toMatchObject({ code: "invalid_input" })
    expect(entries.find(e => e.alias === "newshop")).toBeUndefined()
  })

  it("rejects reserved authorizationParams before persisting", async () => {
    const sessions = make()
    const err = await errorOf(sessions.start({ alias: "newshop", url: "https://shop.example.com/mcp", authorizationParams: { state: "x" } }))
    expect(err).toMatchObject({ code: "invalid_input" })
    expect(entries.find(e => e.alias === "newshop")).toBeUndefined()
  })

  it("rejects invalid clientMetadataUrl before persisting", async () => {
    const sessions = make()
    const err = await errorOf(sessions.start({ alias: "newshop", url: "https://shop.example.com/mcp", client: { clientMetadataUrl: "https://example.com/" } }))
    expect(err).toMatchObject({ code: "invalid_input" })
    expect(entries.find(e => e.alias === "newshop")).toBeUndefined()
  })

  it("rolls back a newly created import when start fails before the authorization URL", async () => {
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => { entries = config.imports },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      login: async () => { throw new Error("discovery failed") },
    })
    const err = await errorOf(sessions.start({ alias: "newshop", url: "https://shop.example.com/mcp" }))
    expect(err).toMatchObject({ code: "start_failed" })
    expect(entries.find(e => e.alias === "newshop")).toBeUndefined()
  })

  it("rolls back an updated existing import when start fails before the authorization URL", async () => {
    const original = entries.find(e => e.alias === "shop")!
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => { entries = config.imports },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      login: async () => { throw new Error("discovery failed") },
    })
    const err = await errorOf(sessions.start({ alias: "shop", scope: "new.scope", authorizationParams: { prompt: "consent" } }))
    expect(err).toMatchObject({ code: "start_failed" })
    expect(entries.find(e => e.alias === "shop")).toEqual(original)
  })

  it("applies authorizationParams and allowTools to an existing import without url", async () => {
    let seenOpts: Record<string, unknown> | undefined
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => { entries = config.imports },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      callbackPort: 40_000 + Math.floor(Math.random() * 20_000),
      login: async opts => {
        seenOpts = opts as unknown as Record<string, unknown>
        const { loginMcpOAuth } = await import("../oauth.js")
        return loginMcpOAuth({ ...opts, serverUrl: shop.url })
      },
    })
    const started = await sessions.start({ alias: "shop", authorizationParams: { prompt: "consent" }, allowTools: ["search_*"] })
    const back = await browserApproves(started.authorizationUrl)
    await sessions.complete({ loginId: started.loginId, callbackUrl: back, waitMs: 10_000 })
    expect(entries.find(e => e.alias === "shop")?.allowTools).toEqual(["search_*"])
    expect(entries.find(e => e.alias === "shop")?.auth).toMatchObject({ type: "oauth", authorizationParams: { prompt: "consent" } })
    expect(seenOpts?.authorizationParams).toEqual({ prompt: "consent" })
  })

  it("serializes concurrent url-created imports without losing one", async () => {
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => {
        await new Promise(r => setTimeout(r, 5))
        entries = config.imports
      },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      callbackPort: 40_000 + Math.floor(Math.random() * 20_000),
      login: async opts => {
        const { loginMcpOAuth } = await import("../oauth.js")
        return loginMcpOAuth({ ...opts, serverUrl: shop.url })
      },
    })
    const [a, b] = await Promise.all([
      sessions.start({ alias: "alpha", url: "https://shop.example.com/alpha" }),
      sessions.start({ alias: "beta", url: "https://shop.example.com/beta" }),
    ])
    expect(a.status).toBe("pending")
    expect(b.status).toBe("pending")
    expect(entries.map(e => e.alias)).toContain("alpha")
    expect(entries.map(e => e.alias)).toContain("beta")
  })

  it("rolls back only the fields this start changed, preserving concurrent edits", async () => {
    let started = false
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => {
        entries = config.imports
        if (!started) {
          started = true
          // A concurrent writer updates unrelated fields while OAuth discovery is in flight.
          entries = entries.map(e =>
            e.alias === "shop"
              ? { ...e, forwardCaller: true, auth: { type: "oauth" as const, scope: "other.scope" } }
              : e
          )
        }
      },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      login: async () => { throw new Error("discovery failed") },
    })
    const err = await errorOf(sessions.start({ alias: "shop", authorizationParams: { prompt: "consent" }, allowTools: ["search_*"] }))
    expect(err).toMatchObject({ code: "start_failed" })
    const restored = entries.find(e => e.alias === "shop")!
    expect(restored.forwardCaller).toBe(true)
    expect(restored.auth).toEqual({ type: "oauth", scope: "other.scope" })
    expect(restored.allowTools).toBeUndefined()
  })

  it("keeps a created import that another writer edited during a failed start", async () => {
    let started = false
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => {
        entries = config.imports
        if (!started) {
          started = true
          entries = entries.map(e => (e.alias === "newshop" ? { ...e, forwardCaller: true } : e))
        }
      },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      login: async () => { throw new Error("discovery failed") },
    })
    const err = await errorOf(sessions.start({ alias: "newshop", url: "https://shop.example.com/mcp" }))
    expect(err).toMatchObject({ code: "start_failed" })
    expect(entries.find(e => e.alias === "newshop")?.forwardCaller).toBe(true)
  })

  it("checks input before the secret store, so missing keychain does not mask 400/404/422", async () => {
    const noStore = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => { entries = config.imports },
      io: () => undefined,
    })
    expect((await errorOf(noStore.start({ alias: "" }))).code).toBe("invalid_input")
    expect((await errorOf(noStore.start({ alias: "nope" }))).code).toBe("unknown_import")
    entries.push(entryFor("local", "x", { snapshot: { id: "l", source: "workspace", scope: "m", name: "l", type: "stdio", command: "x" } }))
    expect((await errorOf(noStore.start({ alias: "local" }))).code).toBe("not_remote")
    expect((await errorOf(noStore.start({ alias: "shop" }))).code).toBe("no_secret_store")
    expect((await errorOf(noStore.start({ alias: "newshop", url: "https://shop.example.com/mcp" }))).code).toBe("no_secret_store")
    expect(entries.find(e => e.alias === "newshop")).toBeUndefined()
  })

  it("removes a created import on failure after a normalized reload, regardless of key order or empty scope", async () => {
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: canonicalReload(entries) }) as ImportedMcpsConfig,
      save: async config => { entries = config.imports },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      login: async () => { throw new Error("discovery failed") },
    })
    const err = await errorOf(sessions.start({
      alias: "newshop",
      url: "https://shop.example.com/mcp",
      scope: "",
      authorizationParams: { prompt: "consent" },
      allowTools: ["search_*"],
    }))
    expect(err).toMatchObject({ code: "start_failed" })
    expect(entries.find(e => e.alias === "newshop")).toBeUndefined()
  })

  it("leaves concurrently edited login fields intact on rollback", async () => {
    entries[0] = {
      ...entries[0]!,
      allowTools: ["before_*"],
      auth: { type: "oauth", scope: "old.scope", authorizationParams: { prompt: "login" } },
    }
    let started = false
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => {
        entries = config.imports
        if (!started) {
          started = true
          entries = entries.map(e =>
            e.alias === "shop"
              ? {
                  ...e,
                  allowTools: ["concurrent_*"],
                  auth: {
                    type: "oauth" as const,
                    scope: "concurrent.scope",
                    authorizationParams: { prompt: "concurrent" },
                  },
                }
              : e
          )
        }
      },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      login: async () => { throw new Error("discovery failed") },
    })
    const err = await errorOf(sessions.start({
      alias: "shop",
      scope: "attempted.scope",
      authorizationParams: { prompt: "attempted" },
      allowTools: ["attempted_*"],
    }))
    expect(err).toMatchObject({ code: "start_failed" })
    expect(entries.find(e => e.alias === "shop")).toMatchObject({
      allowTools: ["concurrent_*"],
      auth: { scope: "concurrent.scope", authorizationParams: { prompt: "concurrent" } },
    })
  })

  it("still reverts untouched login fields when only one field was concurrently edited", async () => {
    entries[0] = {
      ...entries[0]!,
      allowTools: ["before_*"],
      auth: { type: "oauth", scope: "old.scope", authorizationParams: { prompt: "login" } },
    }
    let started = false
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async config => {
        entries = config.imports
        if (!started) {
          started = true
          entries = entries.map(e => (e.alias === "shop" ? { ...e, allowTools: ["concurrent_*"] } : e))
        }
      },
      markOAuth: async () => {},
      io: () => io,
      now: () => clock,
      login: async () => { throw new Error("discovery failed") },
    })
    const err = await errorOf(sessions.start({
      alias: "shop",
      scope: "attempted.scope",
      authorizationParams: { prompt: "attempted" },
      allowTools: ["attempted_*"],
    }))
    expect(err).toMatchObject({ code: "start_failed" })
    expect(entries.find(e => e.alias === "shop")).toMatchObject({
      allowTools: ["concurrent_*"],
      auth: { scope: "old.scope", authorizationParams: { prompt: "login" } },
    })
  })

  it("does not mutate an existing import when another login is already in progress", async () => {
    const original = entries.find(e => e.alias === "shop")!
    const sessions = make()
    const started = await sessions.start({ alias: "shop" })
    expect(started.status).toBe("pending")
    const err = await errorOf(sessions.start({ alias: "shop", scope: "changed.scope", allowTools: ["other_*"] }))
    expect(err).toMatchObject({ code: "login_in_progress" })
    expect(entries.find(e => e.alias === "shop")).toEqual(original)
  })
})
