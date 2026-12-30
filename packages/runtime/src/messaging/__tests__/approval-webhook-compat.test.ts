import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as durable from "../../durable-file.js"
import { runWithProof } from "../../operator-proof/context.js"
import { isApprovalBot } from "../../operator-proof/owner-keys.js"
import { approvalWebhookWarnings } from "../approval-webhook-compat.js"
import { createInboundEndpointStore, type InboundEndpoint } from "../inbound-endpoints.js"
import { handleProviderInbound } from "../http-inbound.js"

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof fs>()
  return { ...actual, linkSync: vi.fn(actual.linkSync) }
})

const secret = "fixture-secret"
const entry = { slug: "approval", provider: "telegram", alias: "default", secret, enabled: true, mode: "route-or-spawn", createdTs: 1 } as const
const configuration = JSON.stringify({ approvals: { humanTelegramIds: ["42"] } })
let directory: string
let file: string
let side: string
let config: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "approval-compat-"))
  file = join(directory, "entries.json")
  side = `${file}.approval-migration`
  config = join(directory, "config.json")
  writeFileSync(config, configuration)
  writeFileSync(file, JSON.stringify({ approval: entry }))
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(directory, { recursive: true, force: true })
})

const load = () => createInboundEndpointStore({ filePath: file })
const asOwner = <T>(fn: () => T): T => runWithProof({ current: () => ({ kind: "operator" }) }, fn)
const state = () => JSON.parse(readFileSync(side, "utf8"))
function rollbackRewrite(slug: string): void {
  const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, InboundEndpoint>
  const { ownerProof: _proof, carriedOverApproval: _legacy, approvalWriteVersion: _written, ...oldFields } = saved[slug]!
  writeFileSync(file, JSON.stringify({ ...saved, [slug]: { ...oldFields, lastSeenTs: 2 } }))
}

async function press(store: ReturnType<typeof load>, value = secret): Promise<boolean> {
  const request = Object.assign(Readable.from(['{"callback_query":{}}']), {
    headers: { "x-telegram-bot-api-secret-token": value },
  })
  const callback = vi.fn(async () => ({ handled: true }))
  await handleProviderInbound(request as never, { writeHead: vi.fn(), end: vi.fn() } as never, "approval", {
    endpointStore: store,
    permissionCallbacks: { alias: "default", handleUpdate: callback },
    isPublicRequest: () => true,
  } as never)
  return callback.mock.calls.length === 1
}

describe("approval webhook upgrade compatibility", () => {
  it("accepts existing callbacks with a rate-limited warning and optional command in health", async () => {
    const store = load()
    expect(await press(store)).toBe(true)
    expect(await press(store)).toBe(true)
    expect(await press(store, "wrong")).toBe(false)
    expect(console.warn).toHaveBeenCalledOnce()
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).toContain("approvals secure-webhook")
    expect(approvalWebhookWarnings(store)[0]?.message).toContain("approvals secure-webhook")
    expect(readFileSync(side, "utf8")).not.toContain(secret)
  })

  it.each(["owner-proven", "carried-over"] as const)("restores a %s entry after the rollback release strips stamps", async mark => {
    if (mark === "owner-proven") writeFileSync(file, JSON.stringify({ approval: { ...entry, ownerProof: true } }))
    const store = load()
    store.flushSync()
    expect(state().accepted[0]?.state).toBe(mark)
    rollbackRewrite("approval")
    expect(JSON.parse(readFileSync(file, "utf8")).approval).not.toHaveProperty("ownerProof")
    expect(JSON.parse(readFileSync(file, "utf8")).approval).not.toHaveProperty("carriedOverApproval")
    const upgraded = load()
    expect(await press(upgraded)).toBe(true)
    expect(upgraded.get("approval")?.ownerProof).toBe(mark === "owner-proven" ? true : undefined)
  })

  it.each([
    { slug: "different" },
    { provider: "generic" },
    { alias: "different" },
    { secret: "different" },
  ])("does not restore acceptance when the stored definition changes to %j", patch => {
    load()
    writeFileSync(file, JSON.stringify({ approval: { ...entry, ...patch, ownerProof: true, carriedOverApproval: true } }))
    expect(load().get("approval")?.ownerProof).toBeUndefined()
    expect(load().get("approval")?.carriedOverApproval).toBeUndefined()
  })

  it("does not accept an unproven write after rollback strips stamps and the alias starts answering approvals", async () => {
    writeFileSync(config, "{}")
    const store = load()
    store.upsert({ ...entry, secret: "new-unproven" })
    expect(JSON.parse(readFileSync(file, "utf8")).approval.approvalWriteVersion).toBe(1)
    rollbackRewrite("approval")
    expect(JSON.parse(readFileSync(file, "utf8")).approval).not.toHaveProperty("approvalWriteVersion")
    writeFileSync(config, configuration)
    expect(await press(load(), "new-unproven")).toBe(false)
    expect(state().accepted).toEqual([])
  })

  it("does not carry over an entry with a newer write stamp when the side file is absent", async () => {
    writeFileSync(file, JSON.stringify({ approval: { ...entry, approvalWriteVersion: 1 } }))
    expect(await press(load())).toBe(false)
    expect(state().accepted).toEqual([])
  })

  it("does not rerun or rewrite a completed migration on load", () => {
    load()
    const writer = vi.spyOn(durable, "writeFileDurableSync")
    load()
    expect(writer).not.toHaveBeenCalled()
  })

  it("keeps a write made during deferral ineligible after rollback", async () => {
    unlinkSync(config)
    const store = load()
    // Missing config allows ordinary endpoint writes but defers grandfathering.
    store.upsert({ ...entry, enabled: false })
    rollbackRewrite("approval")
    writeFileSync(config, configuration)
    const upgraded = load()
    expect(upgraded.get("approval")?.carriedOverApproval).toBeUndefined()
    expect(state().accepted).toEqual([])
  })

  it("defers on missing or invalid JSON and retries when configuration is readable", async () => {
    unlinkSync(config)
    expect(await press(load())).toBe(false)
    expect(state().complete).toBe(false)
    writeFileSync(config, "{")
    expect(await press(load())).toBe(false)
    expect(state().complete).toBe(false)
    writeFileSync(config, configuration)
    expect(await press(load())).toBe(true)
    expect(state().complete).toBe(true)
  })

  it.each([null, "x"] as const)("honors tolerated approval settings with linkAnswerBots %j", async linkAnswerBots => {
    writeFileSync(config, JSON.stringify({ approvals: {
      humanTelegramIds: [42], permissionTelegramUserIds: ["42"], linkAnswerBots, permissionTelegramAlias: null,
    } }))
    expect(isApprovalBot("default", config)).toBe(true)
    expect(await press(load())).toBe(true)
    expect(state().complete).toBe(true)
  })

  it("treats null approvals as readable with no approval aliases", () => {
    writeFileSync(config, '{"approvals":null}')
    expect(isApprovalBot("default", config)).toBe(false)
    load()
    expect(state().complete).toBe(true)
    expect(state().accepted).toEqual([])
  })

  it("preserves corrupt state through saves and restores records after repair", async () => {
    load().flushSync()
    const original = readFileSync(side, "utf8")
    writeFileSync(side, "{")
    const broken = load()
    expect(await press(broken)).toBe(false)
    expect(vi.mocked(console.warn).mock.calls.filter(([line]) => String(line).includes("Repair the state file"))).toHaveLength(1)
    broken.upsert({ slug: "native", provider: "native", alias: "native" })
    broken.flushSync()
    expect(readFileSync(side, "utf8")).toBe("{")
    writeFileSync(side, original)
    expect(await press(load())).toBe(true)
  })

  it("leaves a malformed provider record untouched", async () => {
    load()
    const parsed = state()
    parsed.accepted[0].provider = "generic"
    const malformed = JSON.stringify(parsed)
    writeFileSync(side, malformed)
    const store = load()
    expect(await press(store)).toBe(false)
    store.flushSync()
    expect(readFileSync(side, "utf8")).toBe(malformed)
  })

  it("retries a failed side write on the next save", async () => {
    vi.spyOn(durable, "writeFileDurableSync").mockImplementationOnce(() => { throw new Error("fixture write failure") })
    const store = load()
    expect(await press(store)).toBe(true)
    expect(() => state()).toThrow()
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).toContain("next write or load will retry")
    store.upsert({ ...entry, lastSeenTs: 3 })
    store.flushSync()
    expect(state().complete).toBe(true)
    expect(await press(load())).toBe(true)
  })

  it("updates side records with proven changes and deletion, and leaves refused writes alone", async () => {
    const store = load()
    const original = readFileSync(side, "utf8")
    expect(() => store.upsert({ ...entry, secret: "unproven" })).toThrow("owner's proof")
    expect(() => store.remove("approval")).toThrow("owner's proof")
    expect(readFileSync(side, "utf8")).toBe(original)
    asOwner(() => store.upsert({ ...entry, secret: "proven" }))
    expect(state().accepted[0]?.state).toBe("owner-proven")
    expect(await press(load(), "proven")).toBe(true)
    asOwner(() => store.remove("approval"))
    expect(state().accepted).toEqual([])
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({})
  })

  it("warns once and preserves skipped values through successive saves", async () => {
    const skipped = { badNull: null, badString: "fixture-value", badNumber: 42, badArray: [] }
    writeFileSync(file, JSON.stringify({ approval: entry, ...skipped }))
    const store = load()
    expect(store.list().map(value => value.slug)).toEqual(["approval"])
    expect(vi.mocked(console.warn).mock.calls).toEqual([["[inbound-endpoints] skipped invalid entries"]])
    expect(await press(store)).toBe(true)
    store.upsert({ slug: "__proto__", provider: "native", alias: "test" })
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject(skipped)
    expect(load().get("__proto__")?.slug).toBe("__proto__")
    store.remove("__proto__")
    store.flushSync()
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject(skipped)
  })

  it.each([undefined, 42, "legacy-slug"])("accepts a legacy approval with stored slug %j and missing metadata", async slug => {
    writeFileSync(file, JSON.stringify({
      approval: { slug, provider: "telegram", alias: entry.alias, enabled: true, secret, ownerProof: true },
    }))
    const store = load()
    expect(store.get("approval")?.slug).toBe(typeof slug === "string" ? slug : "approval")
    expect(store.get("approval")?.mode).toBeUndefined()
    expect(store.get("approval")?.createdTs).toBeUndefined()
    expect(await press(store)).toBe(true)
    store.flushSync()
    expect(await press(load())).toBe(true)
  })

  it.each([1, 2, 3])("accepts the on-disk entry when proven write step %s fails", async failAt => {
    writeFileSync(file, JSON.stringify({ approval: { ...entry, ownerProof: true } }))
    const store = load()
    const realWrite = durable.writeFileDurableSync
    let step = 0
    const writer = vi.spyOn(durable, "writeFileDurableSync").mockImplementation((path, data, mode) => {
      if (++step === failAt) throw new Error("fixture write failure")
      realWrite(path, data, mode)
    })
    const change = () => asOwner(() => store.upsert({ ...entry, secret: "new-proven" }))
    if (failAt < 3) expect(change).toThrow("could not save endpoint change")
    else expect(change().secret).toBe("new-proven")
    writer.mockRestore()
    expect(step).toBe(failAt)
    const diskSecret = JSON.parse(readFileSync(file, "utf8")).approval.secret
    expect(diskSecret).toBe(failAt < 3 ? secret : "new-proven")
    if (failAt !== 1) expect(state().previous?.state).toBe("owner-proven")
    expect(await press(load(), diskSecret)).toBe(true)
    expect(state().accepted).toHaveLength(1)
    expect(state().previous).toBeUndefined()
  })

  it.each([1, 2])("preserves proven removal order when step %s fails", async failAt => {
    writeFileSync(file, JSON.stringify({ approval: { ...entry, ownerProof: true } }))
    const store = load()
    const realWrite = durable.writeFileDurableSync
    let step = 0
    const writer = vi.spyOn(durable, "writeFileDurableSync").mockImplementation((path, data, mode) => {
      if (++step === failAt) throw new Error("fixture write failure")
      realWrite(path, data, mode)
    })
    const remove = () => asOwner(() => store.remove("approval"))
    if (failAt === 1) expect(remove).toThrow("could not save endpoint removal")
    else expect(remove()).toBe(true)
    writer.mockRestore()
    expect(state().accepted).toHaveLength(1)
    const restarted = load()
    expect(await press(restarted)).toBe(failAt === 1)
    expect(state().accepted).toHaveLength(failAt === 1 ? 1 : 0)
  })

  it("preserves the prior proven entry if saving an owner-authorized provider change fails", async () => {
    writeFileSync(file, JSON.stringify({ approval: { ...entry, ownerProof: true } }))
    const store = load()
    vi.spyOn(durable, "writeFileDurableSync").mockImplementationOnce(() => { throw new Error("fixture write failure") })
    expect(() => asOwner(() => store.upsert({ ...entry, provider: "native" })))
      .toThrow("could not save endpoint change")
    expect(store.get("approval")?.provider).toBe("telegram")
    expect(await press(load())).toBe(true)
  })

  it.each([1, 2])("withdraws acceptance before saving an unproven change, even if step %s fails", async failAt => {
    writeFileSync(file, JSON.stringify({ approval: { ...entry, ownerProof: true } }))
    writeFileSync(config, "{}")
    const store = load()
    const realWrite = durable.writeFileDurableSync
    let step = 0
    const writer = vi.spyOn(durable, "writeFileDurableSync").mockImplementation((path, data, mode) => {
      if (++step === failAt) throw new Error("fixture write failure")
      realWrite(path, data, mode)
    })
    store.upsert({ ...entry, mode: "route" })
    writer.mockRestore()
    expect(JSON.parse(readFileSync(file, "utf8")).approval.mode).toBe(entry.mode)
    expect(state().accepted).toHaveLength(failAt === 1 ? 1 : 0)
    expect(await press(load())).toBe(failAt === 1)
  })

  it("saves an unproven removal before withdrawing its approval record and retries after a failure", async () => {
    const store = load()
    writeFileSync(config, "{}")
    const realWrite = durable.writeFileDurableSync
    const writer = vi.spyOn(durable, "writeFileDurableSync").mockImplementationOnce(() => {
      throw new Error("fixture write failure")
    })
    expect(store.remove("approval")).toBe(true)
    expect(writer.mock.calls.map(([path]) => path)).toEqual([file])
    expect(state().accepted).toHaveLength(1)
    expect(await press(load())).toBe(true)
    writer.mockClear()
    writer.mockImplementation(realWrite)
    store.flushSync()
    expect(writer.mock.calls.map(([path]) => path)).toEqual([file, side])
    expect(state().accepted).toEqual([])
    expect(load().get("approval")).toBeUndefined()
  })

  it("preserves a damaged side file and records only the newly proven endpoint", async () => {
    writeFileSync(file, JSON.stringify({ approval: entry, other: { ...entry, slug: "other", ownerProof: true } }))
    writeFileSync(side, "damaged")
    const store = load()
    unlinkSync(config)
    asOwner(() => store.upsert({ ...entry, secret: "new-proven" }))
    const preserved = readdirSync(directory).filter(name => name.startsWith("entries.json.approval-migration.damaged-"))
    expect(preserved).toHaveLength(1)
    expect(readFileSync(join(directory, preserved[0]!), "utf8")).toBe("damaged")
    expect(state()).toMatchObject({ complete: true, candidates: [], accepted: [{ slug: "approval", state: "owner-proven" }] })
    const restarted = load()
    expect(await press(restarted, "new-proven")).toBe(true)
    expect(restarted.get("other")?.ownerProof).toBeUndefined()
    expect(restarted.get("other")?.carriedOverApproval).toBeUndefined()
  })

  it("secures an approval after the damaged side file is removed", async () => {
    writeFileSync(side, "damaged")
    const store = load()
    unlinkSync(side)
    expect(asOwner(() => store.upsert({ ...entry, secret: "new-proven" })).ownerProof).toBe(true)
    expect(readdirSync(directory).filter(name => name.includes(".damaged-"))).toHaveLength(0)
    expect(await press(load(), "new-proven")).toBe(true)
  })

  it("copies damaged state privately when hard links are unavailable", async () => {
    writeFileSync(side, "damaged", { mode: 0o644 })
    const store = load()
    const link = vi.mocked(fs.linkSync).mockClear().mockImplementationOnce(() => {
      throw Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" })
    })
    asOwner(() => store.upsert({ ...entry, secret: "new-proven" }))
    expect(link).toHaveBeenCalledOnce()
    const preserved = readdirSync(directory).filter(name => name.startsWith("entries.json.approval-migration.damaged-"))
    expect(preserved).toHaveLength(1)
    const backup = join(directory, preserved[0]!)
    expect(readFileSync(backup, "utf8")).toBe("damaged")
    if (process.platform !== "win32") expect(statSync(backup).mode & 0o777).toBe(0o600)
    expect(await press(load(), "new-proven")).toBe(true)
  })

  it("does not replace damaged state if it cannot be preserved", () => {
    mkdirSync(side)
    const store = load()
    expect(() => asOwner(() => store.upsert({ ...entry, secret: "new-proven" })))
      .toThrow("could not preserve approval webhook state")
    expect(statSync(side).isDirectory()).toBe(true)
    expect(store.get("approval")?.secret).toBe(secret)
  })

  it("finishes a staged write before starting another definition change", async () => {
    writeFileSync(file, JSON.stringify({ approval: { ...entry, ownerProof: true } }))
    const store = load()
    const realWrite = durable.writeFileDurableSync
    const writer = vi.spyOn(durable, "writeFileDurableSync").mockImplementation((path, data, mode) => {
      if (path === file) throw new Error("fixture write failure")
      realWrite(path, data, mode)
    })
    expect(() => asOwner(() => store.upsert({ ...entry, secret: "first" })))
      .toThrow("could not save endpoint change")
    expect(() => asOwner(() => store.upsert({ ...entry, secret: "second" })))
      .toThrow("could not finish saving the previous endpoint change")
    writer.mockRestore()
    expect(await press(load())).toBe(true)
  })

  it("leaves a damaged side file untouched through an unproven write", async () => {
    writeFileSync(config, "{}")
    writeFileSync(side, "damaged")
    load().upsert({ ...entry, secret: "unproven" })
    expect(readFileSync(side, "utf8")).toBe("damaged")
    expect(readdirSync(directory).some(name => name.includes(".damaged-"))).toBe(false)
    expect(await press(load(), "unproven")).toBe(false)
  })

  it("treats a transition without a distinct proven replacement as damaged", async () => {
    load()
    const data = state()
    data.previous = data.accepted[0]
    const malformed = JSON.stringify(data)
    writeFileSync(side, malformed)
    expect(await press(load())).toBe(false)
    expect(readFileSync(side, "utf8")).toBe(malformed)
  })

  it("omits a health note for a disabled carried-over entry", () => {
    writeFileSync(file, JSON.stringify({ approval: { ...entry, enabled: false } }))
    const store = load()
    expect(store.get("approval")?.carriedOverApproval).toBe(true)
    expect(approvalWebhookWarnings(store)).toEqual([])
  })
})
