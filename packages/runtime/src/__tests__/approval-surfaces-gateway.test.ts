import { createHmac } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ApprovalsConfig } from "../config/config.js"
import type { GatewayHandle } from "../index.js"

let home: string
let gateway: GatewayHandle | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agentproto-approval-surfaces-"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("USERPROFILE", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
})

afterEach(async () => {
  try {
    await gateway?.stop()
  } finally {
    gateway = undefined
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
}

async function boot(approvals: ApprovalsConfig, extra: Record<string, unknown> = {}): Promise<GatewayHandle> {
  const configDir = join(home, ".agentproto")
  await mkdir(configDir, { recursive: true })
  await writeFile(join(configDir, "config.json"), JSON.stringify({ approvals, ...extra }))
  const { createGateway } = await import("../index.js")
  gateway = await createGateway({ workspace: home, port: await freePort(), specs: [], boot: false, persist: false })
  return gateway
}

const request = {
  kind: "send",
  title: "Send a message",
  preview: { summary: "Request to send a message" },
  payload: { message: "Hello" },
}
const evidence = { ipAddress: "127.0.0.1", userAgent: "test" }

describe("configured approval surfaces at the gateway", { timeout: 60_000 }, () => {
  it("loads an installed adapter and serves its authenticated decision surface", async () => {
    const packageName = "@example/reach-fixture"
    const pkg = join(home, ".agentproto", "node_modules", packageName)
    await mkdir(pkg, { recursive: true })
    await writeFile(join(pkg, "package.json"), JSON.stringify({ main: "index.mjs" }))
    await writeFile(join(pkg, "index.mjs"), `
      import { createHmac } from "node:crypto"
      export const approvalDecisionAdapter = {
        channel: "fixture_chat",
        form: { id: "fixture_panel" },
        proof: "signed_fixture_actor",
        verifyActor({ actorId, signature }, { approvalId, decision }) {
          if (typeof actorId !== "string") return
          const expected = createHmac("sha256", "fixture-actor-key")
            .update(JSON.stringify([approvalId, decision, actorId])).digest("hex")
          if (signature === expected) return actorId
        },
      }
    `)
    const gw = await boot({ decisionAdapters: [{ package: packageName, secret: "bridge-bearer" }] })
    expect(gw.approvalSurfaces).toContainEqual({
      channel: "fixture_chat", form: "fixture_panel", proof: "signed_fixture_actor",
    })
    const record = gw.approvals.request(request, { operator: true })
    expect(record.channels).toContain("fixture_chat")
    const actorId = "fixture-user-42"
    const signature = createHmac("sha256", "fixture-actor-key")
      .update(JSON.stringify([record.id, "approve", actorId])).digest("hex")
    const decide = (token: string, assertedActor: string) => fetch(
      `${gw.url}/approvals/${record.id}/decision/fixture_chat`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", actorId: assertedActor, signature }),
      },
    )

    expect((await decide(gw.token, actorId)).status).toBe(403)
    expect((await decide("bridge-bearer", "other-user")).status).toBe(403)
    expect(gw.approvals.get(record.id)?.status).toBe("pending")
    const result = await decide("bridge-bearer", actorId)
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({
      status: "approved",
      decision: { channel: "fixture_chat", actorId, signaturePath: expect.any(String) },
    })
  })

  it("advertises only the active Telegram webview with link-only configuration", async () => {
    const gw = await boot({ humanTelegramIds: ["4242"] })
    expect(gw.approvals.request(request, { operator: true }).channels).toContain("telegram")
    expect(gw.approvalSurfaces.filter(surface => surface.channel === "telegram")).toEqual([
      { channel: "telegram", form: "webview", proof: "link_token" },
    ])
  })

  it("proposes a memory from the owner's reasoned refusal", async () => {
    // The stored bot token is what makes the declared human provably able to answer; nothing here calls out.
    const creds = join(home, ".agentproto", "telegram-bot-creds")
    await mkdir(creds, { recursive: true })
    await writeFile(join(creds, "default.json"), "{}")
    const gw = await boot({ humanTelegramIds: ["4242"], uiBaseUrl: "https://ui.example" }, { memory: { captureRefusals: true } })
    const record = gw.approvals.request(request, { operator: true })
    await gw.approvals.decideByChannel(record.id, "deny", "telegram", { ...evidence, actorId: "4242", reason: "not today" })
    const { memoryStoreAt } = await import("../memory/stores.js")
    await vi.waitFor(async () => {
      const proposed = await memoryStoreAt(join(home, ".agentproto", "memory")).list({ proposals: true })
      expect(proposed.map(p => p.item.provenance?.ref)).toEqual([record.id])
    })
  })

  it("keeps the legacy Telegram bridge route and requires tickets on the card channel", async () => {
    const gw = await boot({ telegramBotSecret: "legacy-bearer" })
    expect(gw.approvalSurfaces.filter(surface => surface.channel === "telegram")).toEqual([
      { channel: "telegram", form: "native_actions", proof: "trusted_bridge" },
    ])
    const record = gw.approvals.request(request, { operator: true })
    const { ticket } = gw.approvals.mintCardTicket(record.id)
    await expect(gw.approvals.decideByChannel(record.id, "deny", "ui_card", evidence))
      .rejects.toMatchObject({ code: "missing" })
    await expect(gw.approvals.decideByChannel(record.id, "deny", "telegram", evidence, { ticket }))
      .rejects.toMatchObject({ code: "mismatch" })
    expect(gw.approvals.get(record.id)?.status).toBe("pending")
    await expect(gw.approvals.decideByChannel(record.id, "deny", "ui_card", evidence, { ticket }))
      .resolves.toMatchObject({ status: "denied" })

    const legacy = gw.approvals.request(request, { operator: true })
    const result = await fetch(`${gw.url}/approvals/${legacy.id}/decision/telegram`, {
      method: "POST",
      headers: { authorization: "Bearer legacy-bearer", "content-type": "application/json" },
      body: JSON.stringify({ decision: "deny" }),
    })
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ status: "denied", decision: { channel: "telegram" } })
  })
})
