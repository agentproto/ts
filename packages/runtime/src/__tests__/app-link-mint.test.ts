/**
 * `app_link_mint` takes an optional `sessionId` plus a generic `claims` map
 * (AIP-53 link tokens about an approval or a dossier, not only a session),
 * and `authorizeAppLink` hands the non-reserved claims back.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { registerAppTools } from "../apps/tools.js"
import { createAppRegistry } from "../apps/registry.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { authorizeAppLink } from "../apps/link-auth.js"
import { installApprovalPageSettings } from "../apps/link-gate.js"
import { verifyAppLinkSessionToken, verifyAppLinkToken } from "../apps/link-token.js"
import type { TelegramBotCredsStore } from "../messaging/telegram-bot-creds.js"
import { FAKE_BOT_TOKEN, signInitData, buildInitDataFields } from "./helpers/telegram-init-data-fixture.js"

const readLinkPolicy = vi.hoisted(() => vi.fn(async () => ({ state: "off" as string })))
vi.mock("../links/read-settings.js", () => ({ readLinkPolicy }))

const APP_ID = "@test/approvals"

const telegramCreds: TelegramBotCredsStore = {
  read: async alias => (alias === "default" ? { token: FAKE_BOT_TOKEN } : null),
  write: async () => {},
  exists: async alias => alias === "default",
}

async function setup(share: { sharePublicBase?: string; shareRouteId?: string } = {}, installedAs: string = APP_ID, callerSessionId?: string) {
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({
    appId: installedAs,
    dir: "/tmp/approvals",
    agents: [],
    workflows: [],
    unvalidatedAgentTools: [],
    ui: {
      path: "/tmp/approvals/ui.html",
      tools: ["approval_probe"],
      toolScope: { approval_probe: { approvalId: "$link.approvalId" } },
    },
  })
  const server = new McpServer({ name: "link-mint-test", version: "0.0.0" })
  registerAppTools(server, {
    registry: createSessionsRegistry({ persist: false }),
    appRegistry,
    listRegisteredToolIds: async () => [],
    resolveAgentAdapter: (async () => {
      throw new Error("not used")
    }) as never,
    waitForSessionTerminal: async () => {},
    ...(callerSessionId ? { callerSessionId } : {}),
    ...(Object.keys(share).length > 0 ? { share } : {}),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "link-mint-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  const mint = (args: Record<string, unknown>) =>
    client.callTool({ name: "app_link_mint", arguments: { appId: APP_ID, telegramUserId: "42", ...args } })
  return { mint }
}

function text(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  return content?.find(c => c.type === "text")?.text ?? ""
}
const isError = (r: unknown): boolean => (r as { isError?: boolean }).isError === true

describe("app_link_mint: optional sessionId and generic claims", () => {
  let mint: Awaited<ReturnType<typeof setup>>["mint"]
  let restorePageApp: (() => void) | undefined
  beforeEach(async () => {
    restorePageApp = installApprovalPageSettings(async () => ({ uiBaseUrl: `https://host.example/apps/${APP_ID}/ui` }))
    ;({ mint } = await setup())
  })
  afterEach(() => restorePageApp?.())

  it("refuses legacy link issuance when the policy is enabled", async () => {
    readLinkPolicy.mockResolvedValueOnce({ state: "on" })
    const result = await mint({ sessionId: "sess_1", publicBase: "https://caller.example", deviceId: "caller" })
    expect(isError(result)).toBe(true)
    expect(text(result)).toBe("Open the app in the paired browser.")
  })

  it("reports invalid settings to session callers and keeps their off behavior", async () => {
    const { mint: sessionMint } = await setup({}, APP_ID, "sess_example")
    readLinkPolicy.mockResolvedValueOnce({ state: "invalid" })
    expect(text(await sessionMint({ sessionId: "sess_example" }))).toBe("Fix the host app link policy settings.")
    readLinkPolicy.mockResolvedValueOnce({ state: "on" })
    expect(text(await sessionMint({ sessionId: "sess_example" }))).toBe("This link is not available.")
    expect(isError(await sessionMint({ sessionId: "sess_example" }))).toBe(false)
  })

  it("mints a claims-only link whose exchange yields a session token and the claims in the body", async () => {
    const minted = await mint({ claims: { approvalId: "a1" } })
    expect(isError(minted)).toBe(false)
    const { linkToken } = JSON.parse(text(minted)) as { linkToken: string }

    const verified = verifyAppLinkToken(linkToken)
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.payload.claims.approvalId).toBe("a1")
      expect(verified.payload.claims.sessionId).toBeUndefined()
      expect(verified.payload.pendingTelegramAuth).toBe(true)
    }

    const exchanged = await authorizeAppLink({
      linkToken,
      initData: signInitData(buildInitDataFields({ userId: 42 }), FAKE_BOT_TOKEN),
      telegramCreds,
    })
    expect(exchanged.ok).toBe(true)
    if (!exchanged.ok) throw new Error("unreachable")
    expect(exchanged.sessionId).toBeUndefined()
    expect(exchanged.claims).toEqual({ approvalId: "a1" })
    const session = verifyAppLinkSessionToken(exchanged.sessionToken)
    expect(session.ok).toBe(true)
    if (session.ok) {
      expect(session.payload.claims.approvalId).toBe("a1")
      expect(session.payload.claims.telegramUserId).toBe("42")
    }
  })

  it("a sessionId plus claims keeps both, and the exchange never returns the daemon-owned claims", async () => {
    const minted = await mint({ sessionId: "sess_1", claims: { approvalId: "a1" }, botAlias: "default", sessionTtlMs: 60_000 })
    const { linkToken } = JSON.parse(text(minted)) as { linkToken: string }
    const exchanged = await authorizeAppLink({
      linkToken,
      initData: signInitData(buildInitDataFields({ userId: 42 }), FAKE_BOT_TOKEN),
      telegramCreds,
    })
    expect(exchanged.ok).toBe(true)
    if (!exchanged.ok) throw new Error("unreachable")
    expect(exchanged.sessionId).toBe("sess_1")
    expect(exchanged.claims).toEqual({ sessionId: "sess_1", approvalId: "a1" })
  })

  it("a session-only mint is unchanged", async () => {
    const minted = await mint({ sessionId: "sess_1" })
    expect(isError(minted)).toBe(false)
    const body = JSON.parse(text(minted)) as { sessionId: string; linkToken: string }
    expect(body.sessionId).toBe("sess_1")
  })

  const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
    ["neither a sessionId nor claims", {}, /sessionId.*claims/],
    ["an empty claims map and no sessionId", { claims: {} }, /sessionId.*claims/],
    ["a reserved claim name", { claims: { telegramUserId: "7" } }, /reserved/],
    ["each other reserved name", { claims: { appId: "x" } }, /reserved/],
    ["a bad claim name", { claims: { "1bad": "x" } }, /invalid/],
    ["a claim name with a dash", { claims: { "a-b": "x" } }, /invalid/],
    ["a claim name over 32 characters", { claims: { [`a${"b".repeat(32)}`]: "x" } }, /invalid/],
    ["an empty claim value", { claims: { approvalId: "" } }, /1 to 200/],
    ["a claim value over 200 characters", { claims: { approvalId: "x".repeat(201) } }, /1 to 200/],
    [
      "nine claims",
      { claims: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`c${i}`, "v"])) },
      /at most 8/,
    ],
    ["sessionId repeated inside claims", { sessionId: "sess_1", claims: { sessionId: "sess_2" } }, /sessionId/],
    ["sessionId only inside claims", { claims: { sessionId: "sess_2" } }, /sessionId/],
  ]
  for (const [label, args, pattern] of refusals) {
    it(`refuses ${label}`, async () => {
      const result = await mint(args)
      expect(isError(result)).toBe(true)
      expect(text(result)).toMatch(pattern)
    })
  }

  it("accepts the boundary values: 8 claims, a 200 character value, a 32 character name", async () => {
    const claims = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`c${i}`, "v"]))
    Object.assign(claims, { [`a${"b".repeat(31)}`]: "x".repeat(200) })
    expect(isError(await mint({ claims }))).toBe(false)
  })
})

describe("app_link_mint: the one share-link rule", () => {
  it("returns the permanent device url when a device route and a public base are known", async () => {
    const { mint } = await setup({ sharePublicBase: "https://abc.agentproto.cloud", shareRouteId: "abc" })
    const body = JSON.parse(text(await mint({ claims: { dossier: "d1" }, path: "i/default/pad?x=y" }))) as {
      linkKind: string
      url?: string
    }
    expect(body.linkKind).toBe("device")
    expect(body.url).toBe(
      `https://abc.agentproto.cloud/d/abc/apps/${APP_ID}/ui/i/default/pad?x=y`,
    )
  })

  it("falls back to the token when no device is paired", async () => {
    const { mint } = await setup()
    const body = JSON.parse(text(await mint({ claims: { dossier: "d1" } }))) as {
      linkKind: string
      url?: string
      fallbackReason?: string
    }
    expect(body.linkKind).toBe("token")
    expect(body.url).toBeUndefined()
    expect(typeof body.fallbackReason).toBe("string")
  })

  it("a per-call deviceId + publicBase overrides the host defaults", async () => {
    const { mint } = await setup()
    const body = JSON.parse(
      text(await mint({ claims: { dossier: "d1" }, deviceId: "xyz", publicBase: "https://xyz.agentproto.cloud" })),
    ) as { linkKind: string; url?: string }
    expect(body.linkKind).toBe("device")
    expect(body.url).toContain("https://xyz.agentproto.cloud/d/xyz/apps/")
  })
})

describe("app_link_mint: an approval link token is only valid for the approval page app", () => {
  const withPageApp = async (read: () => Promise<string | undefined>, installedAs: string, fn: (mint: Awaited<ReturnType<typeof setup>>["mint"]) => Promise<void>) => {
    const restore = installApprovalPageSettings(async () => ({ uiBaseUrl: await read() }))
    try {
      await fn((await setup({}, installedAs)).mint)
    } finally {
      restore()
    }
  }
  it("refuses an approval claim for any other app, with or without a session id", async () => {
    await withPageApp(async () => "https://host.example/apps/@other/page/ui", APP_ID, async mint => {
      const refused = await mint({ claims: { approvalId: "a1" } })
      expect(isError(refused)).toBe(true)
      expect(text(refused)).toContain("an approval link token is only valid for the approval page app")
      expect(isError(await mint({ sessionId: "sess_1", claims: { approvalId: "a1" } }))).toBe(true)
    })
  })
  it("takes it for a configured page app", async () => {
    await withPageApp(async () => `https://host.example/d/route1/apps/${APP_ID}/ui/`, APP_ID, async mint => {
      expect(isError(await mint({ claims: { approvalId: "a1" } }))).toBe(false)
    })
  })
  it("with no page app configured, the built-in app and its former id take it and another app does not", async () => {
    await withPageApp(async () => undefined, "@agentproto/session-chat", async mint => {
      expect(isError(await mint({ appId: "@agentproto/session-chat", claims: { approvalId: "a1" } }))).toBe(false)
      expect(isError(await mint({ appId: "@agentik/session-chat", claims: { approvalId: "a1" } }))).toBe(false)
    })
    await withPageApp(async () => undefined, APP_ID, async mint => {
      expect(isError(await mint({ claims: { approvalId: "a1" } }))).toBe(true)
    })
  })
  it("reads the setting at each call, in both directions, and a reader that fails leaves the built-in app alone", async () => {
    let current: string | undefined = `https://host.example/apps/${APP_ID}/ui`
    let failing = false
    await withPageApp(async () => { if (failing) throw new Error("unreadable"); return current }, APP_ID, async mint => {
      expect(isError(await mint({ claims: { approvalId: "a1" } }))).toBe(false)
      current = undefined
      expect(isError(await mint({ claims: { approvalId: "a1" } }))).toBe(true)
      current = `https://host.example/apps/${APP_ID}/ui`
      failing = true
      expect(isError(await mint({ claims: { approvalId: "a1" } }))).toBe(true)
    })
  })
  it("a link about a session or about another claim is minted for any app, as before", async () => {
    await withPageApp(async () => undefined, APP_ID, async mint => {
      expect(isError(await mint({ sessionId: "sess_1" }))).toBe(false)
      expect(isError(await mint({ claims: { dossier: "d1" } }))).toBe(false)
    })
  })
})
