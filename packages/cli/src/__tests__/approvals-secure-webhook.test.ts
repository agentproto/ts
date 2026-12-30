/**
 * Taking over the entry of an approval bot: one command, against a double of the
 * Bot API that keeps refused updates and delivers them again.
 */
import { describe, expect, it } from "vitest"

import { runApprovalsSecureWebhook, type Entry, type SecureWebhookDeps } from "../commands/approvals-secure-webhook.js"

const URL_OURS = "https://daemon.example/inbound/owner"
const TOKEN = "123:bot-token"
const OLD = "old-secret"

/** The Bot API as far as this goes: one webhook, and updates that stay until the webhook answers 2xx. */
function world(over: { url?: string; failing?: "set" | "check" | "write"; lost?: number; refusedAfter?: boolean } = {}) {
  const entry: Entry = { slug: "owner", provider: "telegram", alias: "default", secret: OLD, mode: "route-or-spawn", enabled: true }
  const hook = { url: over.url ?? URL_OURS, secret: OLD }
  const pending: number[] = []
  const delivered: number[] = []
  const calls: Array<{ method: string; body?: Record<string, unknown> }> = []
  let out = ""
  let next = 0
  let sets = 0
  let writes = 0
  let lost = over.lost ?? 0
  const deliver = (): void => {
    for (let i = pending.length - 1; i >= 0; i--) if (hook.secret === entry.secret) delivered.push(...pending.splice(i, 1))
  }
  /** The person writes to the bot. */
  const message = (): void => {
    pending.push(++next)
    deliver()
  }
  const deps: Partial<SecureWebhookDeps> = {
    env: {},
    out: t => void (out += t),
    err: t => void (out += t),
    interactive: () => true,
    ask: async () => (message(), "daemon.example"),
    settings: async () => ({ bots: ["default"], publicUrls: ["https://daemon.example"] }),
    entries: async () => [{ ...entry }],
    token: async () => TOKEN,
    telegram: async (_token, method, body) => {
      calls.push({ method, ...(body ? { body } : {}) })
      message()
      if (method === "getWebhookInfo") return over.failing === "check" && sets === 1 ? { ok: false } : { ok: true, result: { url: hook.url, max_connections: 7, pending_update_count: pending.length } }
      if (body?.drop_pending_updates) pending.length = 0
      if (over.failing === "set" && sets === 0) return (sets++, { ok: false, description: "no" })
      sets++
      hook.secret = body!.secret_token as string
      message()
      return { ok: true }
    },
    discover: async () => ({ found: { url: "http://127.0.0.1:18791" } }) as never,
    writeEntry: async (_base, _token, args) => {
      message()
      if (over.refusedAfter && writes++ > 0) return { ok: false, refused: true, message: "no" }
      if (over.failing === "write") return { ok: false, refused: true, message: `refused ${args.secret as string}` }
      entry.secret = args.secret as string
      entry.ownerProof = true
      // Written, and the answer lost on the way back.
      if (lost > 0) return (lost--, { ok: false, message: "connection closed" })
      return { ok: true }
    },
  }
  /** Telegram retries what it could not deliver. */
  const settle = (): void => (message(), deliver())
  return { entry, hook, pending, delivered, calls, deps, settle, out: () => out, sent: () => next }
}

const everyMessageArrived = (w: ReturnType<typeof world>): void => {
  w.settle()
  expect(w.pending).toEqual([])
  expect([...w.delivered].sort((a, b) => a - b)).toEqual(Array.from({ length: w.sent() }, (_, i) => i + 1))
}

describe("approvals secure-webhook", () => {
  it("gives the entry and the webhook a new secret, loses no message and prints no secret", async () => {
    const w = world()
    expect(await runApprovalsSecureWebhook([], w.deps)).toBe(0)
    expect(w.entry.secret).not.toBe(OLD)
    expect(w.entry.ownerProof).toBe(true)
    expect(w.hook).toEqual({ url: URL_OURS, secret: w.entry.secret })
    expect(w.calls.map(c => c.method)).not.toContain("deleteWebhook")
    expect(w.calls.find(c => c.method === "setWebhook")!.body).toEqual({ url: URL_OURS, secret_token: w.entry.secret, max_connections: 7 })
    for (const secret of [OLD, w.entry.secret!, TOKEN]) expect(w.out()).not.toContain(secret)
    everyMessageArrived(w)
  })

  it("uses the daemon's pending secret if automatic renewal stages it first", async () => {
    const w = world()
    const automatic = "a".repeat(64)
    const write = w.deps.writeEntry!
    w.entry.approvalWebhook = "carried-over-v1"
    w.deps.writeEntry = async (base, token, args) => {
      if (args.stage_approval_webhook_secret === true) {
        w.entry.pendingWebhookSecret = automatic
        return { ok: args.secret === automatic, refused: args.secret !== automatic }
      }
      return write(base, token, args)
    }
    expect(await runApprovalsSecureWebhook([], w.deps)).toBe(0)
    expect(w.calls.find(call => call.method === "setWebhook")?.body?.secret_token).toBe(automatic)
    expect(w.entry.secret).toBe(automatic)
  })

  it.each(["set", "check", "write"] as const)("puts the old state back when the %s step fails", async failing => {
    const w = world({ failing })
    expect(await runApprovalsSecureWebhook([], w.deps)).toBe(2)
    expect(w.entry.secret).toBe(OLD)
    expect(w.hook).toEqual({ url: URL_OURS, secret: OLD })
    expect(w.out()).toContain("nothing changed")
    expect(w.out()).not.toContain(OLD)
    expect(w.out()).not.toMatch(/[0-9a-f]{64}/)
    everyMessageArrived(w)
  })

  it("asks again with the same secret when the daemon's answer is lost", async () => {
    const w = world({ lost: 1 })
    expect(await runApprovalsSecureWebhook([], w.deps)).toBe(0)
    expect(w.hook.secret).toBe(w.entry.secret)
    everyMessageArrived(w)
  })

  it("does not say nothing changed when a lost answer is followed by a refusal", async () => {
    const w = world({ lost: 1, refusedAfter: true })
    expect(await runApprovalsSecureWebhook([], w.deps)).toBe(2)
    expect(w.out()).toContain("may or may not have been rewritten")
    expect(w.out()).not.toContain("nothing changed")
    expect(w.hook.secret).toBe(w.entry.secret)
    everyMessageArrived(w)
  })

  it("keeps the new secret and says so when no answer comes, and can be run again by slug", async () => {
    const w = world({ lost: 2 })
    expect(await runApprovalsSecureWebhook([], w.deps)).toBe(2)
    expect(w.out()).toContain("may or may not have been rewritten")
    expect(w.out()).not.toContain("nothing changed")
    expect(w.hook.secret).toBe(w.entry.secret)
    expect(await runApprovalsSecureWebhook(["owner"], w.deps)).toBe(0)
    expect(w.hook.secret).toBe(w.entry.secret)
    everyMessageArrived(w)
  })

  it('does not take "yes" for the address', async () => {
    const w = world()
    expect(await runApprovalsSecureWebhook([], { ...w.deps, ask: async () => "yes" })).toBe(0)
    expect(w.calls.map(c => c.method)).toEqual(["getWebhookInfo"])
    expect(w.entry.secret).toBe(OLD)
  })

  it.each([
    ["is empty", ""],
    ["is another host", "https://elsewhere.example/inbound/owner"],
    ["is another path", "https://daemon.example/inbound/other"],
    ["is not https", "http://daemon.example/inbound/owner"],
    ["is a longer path", "https://daemon.example/apps/x/inbound/owner"],
    ["has a query", "https://daemon.example/inbound/owner?mode=spawn"],
  ])("changes nothing when the webhook address %s", async (_n, url) => {
    const w = world({ url })
    expect(await runApprovalsSecureWebhook([], w.deps)).toBe(2)
    expect(w.calls.map(c => c.method)).toEqual(["getWebhookInfo"])
    expect(w.out()).toContain("Nothing was changed")
    expect(w.entry.secret).toBe(OLD)
  })

  it.each([
    ["an agent session", { env: { AGENTPROTO_SESSION_ID: "sess_1" } }],
    ["a pipe", { interactive: () => false }],
  ])("is refused in %s", async (_n, over) => {
    const w = world()
    expect(await runApprovalsSecureWebhook([], { ...w.deps, ...over })).toBe(2)
    expect(w.calls).toEqual([])
  })
})
