/**
 * The daemon side, end to end and without a terminal: an import that is not
 * connected says who to ask and how (`authRequired`), the person approves
 * through `McpLoginSessions`, and the same proxy registry then lists and calls
 * the server's tools. A fake OAuth server stands in for the service; the
 * imports file lives in a temporary AGENTPROTO_HOME.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setMcpCredentialDeps } from "../credential-deps.js"
import { IMPORTED_MCPS_PATH, loadImportedMcps, saveImportedMcps } from "../imports.js"
import { McpLoginSessions } from "../login-session.js"
import { McpProxyRegistry } from "../proxy.js"
import { browserApproves, startFakeOAuthServer, type FakeOAuthServer } from "./fake-oauth-server.js"

let home: string
let oauth: FakeOAuthServer
let registry: McpProxyRegistry
const store = new Map<string, string>()

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "mcp-login-daemon-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
  store.clear()
  setMcpCredentialDeps({
    resolveMcpSecret: async ref => store.get(ref),
    storeMcpSecret: async (ref, value) => void store.set(ref, value),
  })
  oauth = await startFakeOAuthServer()
  await saveImportedMcps(
    {
      version: 1,
      imports: [
        {
          id: "manual:test:shop",
          alias: "shop",
          addedAt: "2026-01-01T00:00:00.000Z",
          snapshot: { id: "manual:test:shop", source: "workspace", scope: "manual", name: "shop", type: "http", url: oauth.url },
          resolve: "snapshot",
          auth: { type: "oauth" },
        },
      ],
    },
    IMPORTED_MCPS_PATH()
  )
  registry = new McpProxyRegistry()
})

afterEach(async () => {
  setMcpCredentialDeps({})
  vi.unstubAllEnvs()
  await oauth.close()
  rmSync(home, { recursive: true, force: true })
})

describe("connecting an imported OAuth MCP through the daemon", () => {
  it("tells the agent who to ask, then connects, lists and calls", async () => {
    // Never tried: the status already says who to ask, before any connection attempt.
    const fresh = (await registry.listAliases()).find(a => a.alias === "shop")!
    expect(fresh.status).toBe("pending")
    expect(fresh.authRequired?.action).toMatch(/mcp_login_start/)
    // Not connected: the failure carries the alias and the sentence to follow.
    const before = await registry.listTools("shop")
    expect(before.ok).toBe(false)
    expect(before.ok === false && before.error).toContain('mcp_login_start {"alias":"shop"}')
    const status = (await registry.listAliases()).find(a => a.alias === "shop")!
    expect(status.status).toBe("error")
    expect(status.authRequired).toMatchObject({ alias: "shop" })
    expect(status.authRequired!.action).toMatch(/Ask the person to connect "shop".*mcp_login_start.*authorization link/)

    // The person approves; the agent only relays the link and the pasted address.
    const sessions = new McpLoginSessions({ callbackPort: 40_000 + Math.floor(Math.random() * 20_000) })
    const started = await sessions.start({ alias: "shop" }, { proxy: registry })
    const pasted = await browserApproves(started.authorizationUrl)
    const done = await sessions.complete({ loginId: started.loginId, callbackUrl: pasted, waitMs: 10_000 })
    expect(done).toMatchObject({ status: "connected", alias: "shop", tools: ["search_catalog"] })

    // The same registry now works, without a restart and without the CLI.
    const after = (await registry.listAliases()).find(a => a.alias === "shop")!
    expect(after).toMatchObject({ status: "connected", toolCount: 1 })
    expect(after.authRequired).toBeUndefined()
    expect(await registry.listTools("shop")).toMatchObject({ ok: true, tools: [{ name: "search_catalog" }] })
    expect(await registry.callTool("shop", "search_catalog", {})).toMatchObject({ ok: true })
    // The login leaves no secret in the imports file.
    const file = JSON.stringify(await loadImportedMcps())
    for (const secret of [...oauth.codes, ...oauth.issued]) expect(file).not.toContain(secret)
  })

  it("marks an import that had no auth as OAuth once connected", async () => {
    await saveImportedMcps(
      {
        version: 1,
        imports: [
          {
            id: "manual:test:shop",
            alias: "shop",
            addedAt: "2026-01-01T00:00:00.000Z",
            snapshot: { id: "manual:test:shop", source: "workspace", scope: "manual", name: "shop", type: "http", url: oauth.url },
            resolve: "snapshot",
          },
        ],
      },
      IMPORTED_MCPS_PATH()
    )
    const sessions = new McpLoginSessions({ callbackPort: 40_000 + Math.floor(Math.random() * 20_000) })
    const started = await sessions.start({ alias: "shop", scope: "catalog.read" }, { proxy: registry })
    const pasted = await browserApproves(started.authorizationUrl)
    expect((await sessions.complete({ loginId: started.loginId, callbackUrl: pasted, waitMs: 10_000 })).status).toBe("connected")
    expect((await loadImportedMcps()).imports[0]!.auth).toEqual({ type: "oauth", scope: "catalog.read" })
    expect(await registry.listTools("shop")).toMatchObject({ ok: true })
  })
})
