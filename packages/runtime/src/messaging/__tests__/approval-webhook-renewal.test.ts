import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createProbeResponder, handleWebhookProcessChallenge, WEBHOOK_PROCESS_CHALLENGE_HEADER } from "../../ingress-guard.js"
import { runWithProof } from "../../operator-proof/context.js"
import { handleInboundEndpointWrite } from "../../orchestration/inbound-endpoint-write.js"
import { createInboundEndpointStore } from "../inbound-endpoints.js"
import { handleProviderInbound } from "../http-inbound.js"
import { renewApprovalWebhook, type RenewalDeps } from "../approval-webhook-renewal.js"

const origin = "https://daemon.example"
const url = `${origin}/inbound/approval`
const old = "fixture-original-secret"
const entry = { slug: "approval", provider: "telegram", alias: "default", secret: old, enabled: true, mode: "route-or-spawn", createdTs: 1 } as const
const configuration = JSON.stringify({ approvals: { humanTelegramIds: ["42"] } })
const settings = { url, has_custom_certificate: false, max_connections: 9, allowed_updates: ["callback_query"] }
const identity = { instanceId: "fixture", probeKey: "fixture-key" }
let directory: string
let file: string
let config: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "approval-renewal-"))
  file = join(directory, "entries.json")
  config = join(directory, "config.json")
  writeFileSync(config, configuration)
  writeFileSync(file, JSON.stringify({ approval: entry }))
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(directory, { recursive: true, force: true })
})

const load = () => createInboundEndpointStore({ filePath: file })
async function press(store: ReturnType<typeof load>, secret: string): Promise<boolean> {
  const request = Object.assign(Readable.from(['{"callback_query":{}}']), {
    headers: { "x-telegram-bot-api-secret-token": secret },
  })
  const response = { writeHead: vi.fn(), end: vi.fn() }
  const callback = vi.fn(async () => ({ handled: true }))
  await handleProviderInbound(request as never, response as never, "approval", {
    endpointStore: store,
    permissionCallbacks: { alias: "default", handleUpdate: callback },
    isPublicRequest: () => true,
  } as never)
  return callback.mock.calls.length === 1
}

function reach(probe: ReturnType<typeof createProbeResponder>, headers: HeadersInit | undefined): Response {
  const challenge = new Headers(headers).get(WEBHOOK_PROCESS_CHALLENGE_HEADER)
  const writeHead = vi.fn()
  expect(handleWebhookProcessChallenge(
    { headers: { [WEBHOOK_PROCESS_CHALLENGE_HEADER]: challenge } } as never,
    { writeHead, end: vi.fn() } as never,
    probe,
  )).toBe(true)
  expect(writeHead).toHaveBeenCalledWith(404, { "cache-control": "no-store" })
  return new Response(null, { status: 404 })
}

function world(store = load()) {
  const probe = createProbeResponder({ identity })
  const api = vi.fn<NonNullable<RenewalDeps["callTelegram"]>>(async (_token, method) =>
    ({ ok: true, result: method === "getWebhookInfo" ? settings : true }))
  const warn = vi.fn()
  const deps: RenewalDeps = {
    store, publicUrls: () => [origin], readToken: async () => "fixture-token",
    confirmProcess: address => probe.confirmProcess(address, async (input, init) => {
      expect(input).toBe(url)
      return reach(probe, init?.headers)
    }),
    warn, callTelegram: api,
  }
  return { deps, api, warn, probe }
}

describe("approval webhook renewal", () => {
  it("carries over old callbacks and rate-limits the warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const store = load()
    expect(await press(store, old)).toBe(true)
    expect(await press(store, old)).toBe(true)
    expect(warn.mock.calls.flat().filter(line => String(line).includes("carried-over"))).toHaveLength(1)
    expect(store.get("approval")?.ownerProof).toBeUndefined()
  })

  it("keeps the previous file shape and retires the old secret after confirmation", async () => {
    const { deps, api } = world()
    await renewApprovalWebhook("approval", deps)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    expect(Object.keys(saved)).toEqual(["approval"])
    const secret = saved.approval.secret
    expect(secret).toMatch(/^[a-f0-9]{64}$/)
    expect(saved.approval.pendingWebhookSecret).toBeUndefined()
    expect(saved.approval.ownerProof).toBeUndefined()
    expect(api.mock.calls[1]?.[2]).toEqual({
      url, secret_token: secret, max_connections: 9, allowed_updates: ["callback_query"], drop_pending_updates: false,
    })
    expect(await press(load(), old)).toBe(false)
    expect(await press(load(), secret)).toBe(true)
  })

  it.each(["before the swap", "after the swap", "after confirmation"] as const)("restarts %s with the same pending secret", async step => {
    const { deps, api } = world()
    if (step === "before the swap") api.mockImplementationOnce(async () => ({ ok: true, result: settings })).mockRejectedValueOnce(new Error("stopped"))
    if (step === "after the swap") api.mockImplementationOnce(async () => ({ ok: true, result: settings })).mockResolvedValueOnce({ ok: true, result: true }).mockRejectedValueOnce(new Error("stopped"))
    if (step === "after confirmation") {
      const save = deps.store.saveWebhookRenewal!
      vi.spyOn(deps.store, "saveWebhookRenewal").mockImplementation((previous, next) =>
        next.approvalWebhook === "renewed-v1" ? false : save(previous, next))
    }
    await renewApprovalWebhook("approval", deps)
    const restarted = load()
    const pending = restarted.get("approval")?.pendingWebhookSecret
    expect(pending).toMatch(/^[a-f0-9]{64}$/)
    expect(await press(restarted, old)).toBe(true)
    expect(await press(restarted, pending!)).toBe(true)
    const retry = world(restarted)
    await renewApprovalWebhook("approval", retry.deps)
    expect(retry.api.mock.calls[1]?.[2]?.secret_token).toBe(pending)
    expect(load().get("approval")?.secret).toBe(pending)
    expect(await press(load(), old)).toBe(false)
  })

  it("saves the pending secret before speaking to Telegram about the swap", async () => {
    const { deps, api } = world()
    let savedBeforeSwap: unknown
    api.mockImplementation(async (_token, method, body) => {
      if (method === "getWebhookInfo") return { ok: true, result: settings }
      const saved = JSON.parse(readFileSync(file, "utf8"))
      savedBeforeSwap = saved.approval.pendingWebhookSecret
      expect(saved.approval.secret).toBe(old)
      expect(savedBeforeSwap).toBe(body?.secret_token)
      return { ok: true, result: true }
    })
    await renewApprovalWebhook("approval", deps)
    expect(savedBeforeSwap).toMatch(/^[a-f0-9]{64}$/)
    expect(load().get("approval")?.secret).toBe(savedBeforeSwap)
  })

  it("keeps a pending secret if readback gives a different address", async () => {
    const { deps, api } = world()
    api.mockResolvedValueOnce({ ok: true, result: settings })
      .mockResolvedValueOnce({ ok: true, result: true })
      .mockResolvedValueOnce({ ok: true, result: { ...settings, url: "https://other.example/inbound/approval" } })
    await renewApprovalWebhook("approval", deps)
    expect(load().get("approval")?.secret).toBe(old)
    expect(load().get("approval")?.pendingWebhookSecret).toMatch(/^[a-f0-9]{64}$/)
  })

  it.each(["foreign address", "custom certificate", "copied identity"] as const)("never swaps for a %s", async reason => {
    const { deps, api, probe } = world()
    if (reason === "foreign address") api.mockResolvedValueOnce({ ok: true, result: { ...settings, url: "https://other.example/inbound/approval" } })
    if (reason === "custom certificate") api.mockResolvedValueOnce({ ok: true, result: { ...settings, has_custom_certificate: true } })
    if (reason === "copied identity") {
      const copy = createProbeResponder({ identity })
      deps.confirmProcess = address => probe.confirmProcess(address, async (_input, init) => {
        return reach(copy, init?.headers)
      })
    }
    const confirm = vi.fn(deps.confirmProcess)
    deps.confirmProcess = confirm
    await renewApprovalWebhook("approval", deps)
    if (reason === "copied identity") expect(confirm).toHaveBeenCalledOnce()
    else expect(confirm).not.toHaveBeenCalled()
    expect(api.mock.calls.map(([, method]) => method)).toEqual(["getWebhookInfo"])
    expect(load().get("approval")?.pendingWebhookSecret).toBeUndefined()
  })

  it.each(["refused", "unreachable"] as const)("keeps the old secret when Telegram is %s without logging secrets", async fault => {
    const { deps, api, warn } = world()
    api.mockResolvedValueOnce({ ok: true, result: settings })
    api.mockImplementationOnce(async (_token, _method, body) => {
      const detail = `fixture-token ${old} ${String(body?.secret_token)}`
      if (fault === "unreachable") throw new Error(detail)
      return { ok: false, result: detail }
    })
    await renewApprovalWebhook("approval", deps)
    expect(await press(load(), old)).toBe(true)
    expect(warn).toHaveBeenCalledOnce()
    for (const secret of ["fixture-token", old, load().get("approval")!.pendingWebhookSecret!]) {
      expect(warn.mock.calls.flat().join(" ")).not.toContain(secret)
    }
  })

  it("requires owner proof and keeps a single saved secret for overlapping renewals", async () => {
    const store = load()
    const first = "a".repeat(64)
    const second = "b".repeat(64)
    const stage = (secret: string) => handleInboundEndpointWrite({
      slug: entry.slug, alias: entry.alias, provider: entry.provider, secret, stage_approval_webhook_secret: true,
    }, store)
    expect(() => stage(first)).toThrow("owner's proof")
    expect(load().get("approval")?.pendingWebhookSecret).toBeUndefined()
    runWithProof({ current: () => ({ kind: "operator" }) }, () => {
      expect(stage(first)?.isError).toBeUndefined()
      expect(stage(first)?.isError).toBeUndefined()
      expect(stage(second)?.isError).toBe(true)
    })
    expect(load().get("approval")?.pendingWebhookSecret).toBe(first)
    const { deps, api } = world(load())
    await renewApprovalWebhook("approval", deps)
    expect(api.mock.calls[1]?.[2]?.secret_token).toBe(first)
    expect(load().get("approval")?.secret).toBe(first)
  })

  it("refuses unproven creation, changes and deletion", () => {
    const store = load()
    expect(() => store.upsert({ ...entry, slug: "new" })).toThrow("owner's proof")
    expect(() => store.upsert({ ...entry, enabled: false })).toThrow("owner's proof")
    expect(() => store.remove("approval")).toThrow("owner's proof")
  })

  it("does not mark an unmarked entry after the first migration", async () => {
    writeFileSync(config, "{}")
    load()
    writeFileSync(config, configuration)
    writeFileSync(file, JSON.stringify({ approval: entry }))
    expect(await press(load(), old)).toBe(false)
  })

  it("retries migration once the configuration becomes readable", async () => {
    writeFileSync(config, "{")
    expect(await press(load(), old)).toBe(false)
    writeFileSync(config, configuration)
    expect(await press(load(), old)).toBe(true)
  })

  it("never marks an entry written while migration was deferred", async () => {
    writeFileSync(config, "{")
    const deferred = load()
    expect(await press(deferred, old)).toBe(false)
    writeFileSync(config, "{}")
    deferred.upsert({ ...entry, secret: "post-upgrade" })
    deferred.flushSync()
    writeFileSync(config, configuration)
    expect(await press(load(), "post-upgrade")).toBe(false)
  })

  it.each(["entry", "completion"] as const)("does not trust a malformed %s marker", async marker => {
    load()
    if (marker === "entry") writeFileSync(file, JSON.stringify({ approval: { ...entry, approvalWebhook: true } }))
    else writeFileSync(`${file}.approval-migration`, "{}")
    expect(await press(load(), old)).toBe(false)
  })
})
