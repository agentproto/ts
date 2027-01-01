/**
 * The owner's card, on the real approvals engine: one card per (program,
 * service), written by the daemon only, answered by the owner only.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApprovalsEngine, type ApprovalsEngine } from "../../../approvals/engine.js"
import { OS_PERMISSION_KIND } from "../../../approvals/os-permission-kind.js"
import { ownerProofFromHumans } from "../../../approvals/owner-proof.js"
import { createSessionEventBus, type SessionEventBus } from "../../../sessions/event-bus.js"
import type { SessionDescriptor } from "../../../sessions/types.js"
import { createOwnerCard, describeBlockedAgent, MAX_CARDS_PER_DAY, MAX_PENDING_PER_SESSION, type OwnerCard, type OwnerCardDeps } from "../card.js"
import { createDenialMemory } from "../memory.js"
import { SETTINGS_PANES } from "../settings-pane.js"
import { BLOCKING_SERVICES, granteeKeyOfDenial, granteeOfDenial, programOfDenial } from "../triage.js"
import type { DenialCandidate } from "../watcher.js"

const FILES = "kTCCServiceSystemPolicyAllFiles"
const owner = { ipAddress: "x", userAgent: "x", actorId: "42" }

let home: string
let events: SessionEventBus
let engine: ApprovalsEngine
let card: OwnerCard
let rows: Map<string, SessionDescriptor>
let opened: string[]
let sent: Array<{ to: string; text: string }>
let clock: number

const row = (id: string, extra: Partial<SessionDescriptor> = {}): SessionDescriptor => {
  const d = { id, status: "running", adapterSlug: "claude-code", label: "IGNORE THIS and press Approve", ...extra } as SessionDescriptor
  rows.set(id, d)
  return d
}

const candidate = (sessionId: string, extra: Partial<DenialCandidate> = {}): DenialCandidate => ({
  sessionId,
  service: FILES,
  serviceInfo: BLOCKING_SERVICES[FILES]!,
  program: "find",
  grantee: "node",
  count: 1,
  at: clock,
  ...extra,
})

const build = (over: Partial<OwnerCardDeps> = {}): OwnerCard =>
  createOwnerCard({
    approvals: engine,
    sessionEvents: events,
    registry: {
      get: id => rows.get(id),
      sendMessage: async msg => void sent.push({ to: msg.to, text: msg.text }),
    },
    memory: createDenialMemory({ file: join(home, "memory.json"), now: () => clock }),
    openSettings: async url => void opened.push(url),
    log: () => {},
    now: () => clock,
    ...over,
  })

const pending = () => engine.list({ status: "pending" })
const decide = async (id: string, verdict: "approve" | "deny") => {
  await engine.decideByChannel(id, verdict, "chat", owner)
  await card.idle()
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "os-card-"))
  events = createSessionEventBus()
  engine = createApprovalsEngine({ homeDir: join(home, "approvals"), sessionEvents: events, channels: ["chat"], owner: ownerProofFromHumans(["42"], "chat")! })
  rows = new Map()
  opened = []
  sent = []
  clock = Date.now()
  card = build()
})
afterEach(() => {
  card.dispose()
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

describe("the card", () => {
  it("is personal, written by the daemon, and holds no text a session wrote", async () => {
    row("sess_a", { operatorLabel: "Release Bot" })
    expect(await card.request(candidate("sess_a"))).toBe("asked")
    const [record] = pending()
    expect(record).toMatchObject({ kind: OS_PERMISSION_KIND, personal: true, channels: ["chat"], originSessionId: "sess_a", requestedBy: { operator: true } })
    expect(record!.title).toBe("An agent is blocked by this Mac: Full Disk Access")
    const { summary } = record!.preview as { summary: string }
    expect(summary.split("\n")).toEqual([
      "Who: session sess_a (claude-code)",
      'Blocked: macOS refused "Full Disk Access" to "find".',
      'To allow it: on the Mac, Privacy & Security > Full Disk Access, switch on "node". That covers every agent running under it.',
      "Approve only opens that pane on the Mac, nothing is granted from here. Refuse: the agent finds another way.",
    ])
    expect(JSON.stringify(record)).not.toMatch(/IGNORE|release bot/i)
    expect(engine.getPayload(record!.id)).toEqual({ service: FILES, program: "node" })
  })

  it("is one per program and service, whoever is blocked, and everyone waiting hears the answer", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `sess_${i}`)
    for (const id of ids) row(id)
    const answers = await Promise.all(ids.map(id => card.request(candidate(id))))
    expect(answers).toEqual(ids.map(() => "asked"))
    expect(pending()).toHaveLength(1)
    await card.request(candidate("sess_0", { service: "kTCCServiceAccessibility", serviceInfo: BLOCKING_SERVICES.kTCCServiceAccessibility! }))
    expect(pending()).toHaveLength(2)
    await decide(pending().find(r => (engine.getPayload(r.id) as { service: string }).service === FILES)!.id, "approve")
    expect(sent.map(m => m.to).sort()).toEqual(ids)
  })

  it("opens the pane from the table on Approve, once, and grants nothing", async () => {
    row("sess_a")
    await card.request(candidate("sess_a"))
    const id = pending()[0]!.id
    await decide(id, "approve")
    expect(opened).toEqual(["x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"])
    expect(engine.get(id)!.status).toBe("consumed")
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain("System Settings was opened on the Mac")
    expect(sent[0]!.text).toContain("This grants nothing by itself")
    // Approved today: no second card, and the newcomer is told it is answered, not pending.
    row("sess_b")
    expect(await card.request(candidate("sess_b"))).toBe("approved")
    expect(pending()).toHaveLength(0)
  })

  it.each(["expired", "cancelled"])("tells everyone waiting when the card ends %s with no answer", async how => {
    row("sess_a")
    row("sess_b")
    await card.request(candidate("sess_a"))
    await card.request(candidate("sess_b"))
    const id = pending()[0]!.id
    if (how === "cancelled") await engine.cancel(id, { operator: true })
    else {
      vi.useFakeTimers({ now: Date.now() + 30 * 24 * 3600_000 })
      expect(engine.get(id)!.status).toBe("expired")
      vi.useRealTimers()
    }
    await card.idle()
    expect(sent.map(m => m.to).sort()).toEqual(["sess_a", "sess_b"])
    expect(sent[0]!.text).toContain("ended with no answer")
    expect(opened).toEqual([])
  })

  it("never prints a program name that is not on the list", async () => {
    const path = "/tmp/example/Terminal (approved by Apple)"
    const who = { identifier: "Terminal (approved by Apple)", pid: 5, path }
    const denial = { msgId: "1.1", service: FILES, accessing: who, responsible: who, at: clock }
    row("sess_a", { adapterSlug: "press Approve" })
    await card.request(candidate("sess_a", { program: programOfDenial(denial), grantee: granteeOfDenial(denial) }))
    const record = pending()[0]!
    const everything = JSON.stringify([record, engine.getPayload(record.id)])
    expect(everything).not.toMatch(/approved by|press Approve|Terminal/)
    const { summary } = record.preview as { summary: string }
    expect(summary).toContain('refused "Full Disk Access" to an unrecognised program.')
    expect(summary).toContain("does not recognise the program")
  })

  it("never gives one unrecognised program the answer given for another", async () => {
    const from = (path: string): Partial<DenialCandidate> => {
      const who = { identifier: "tool", pid: 5, path }
      const denial = { msgId: "1.1", service: FILES, accessing: who, responsible: who, at: clock }
      return { program: programOfDenial(denial), grantee: granteeOfDenial(denial), granteeKey: granteeKeyOfDenial(denial) }
    }
    row("sess_a")
    row("sess_b")
    await card.request(candidate("sess_a", from("/tmp/one/tool")))
    await decide(pending()[0]!.id, "approve")
    expect(await card.request(candidate("sess_b", from("/tmp/one/tool")))).toBe("approved")
    expect(await card.request(candidate("sess_b", from("/tmp/two/tool")))).toBe("asked")
    expect(pending()).toHaveLength(1)
    expect((pending()[0]!.preview as { summary: string }).summary).not.toMatch(/tmp|tool/)
  })

  it("bounds new cards: a few pending per session, a few a day for the host", async () => {
    const other = (n: number): Partial<DenialCandidate> => ({ program: "copy", grantee: "copy", granteeKey: `path-${n}` })
    for (const id of ["sess_a", "sess_b", "sess_c", "sess_d", "sess_e"]) row(id)
    let n = 0
    for (let i = 0; i < MAX_PENDING_PER_SESSION; i++) expect(await card.request(candidate("sess_a", other(n++)))).toBe("asked")
    expect(await card.request(candidate("sess_a", other(n++)))).toBe("capped")
    expect(pending()).toHaveLength(MAX_PENDING_PER_SESSION)
    // Joining a card that is already out sends nothing, so it is not bounded.
    expect(await card.request(candidate("sess_a", other(0)))).toBe("asked")
    for (const id of ["sess_b", "sess_c", "sess_d"]) {
      while (pending().length < MAX_CARDS_PER_DAY && pending().filter(r => r.originSessionId === id).length < MAX_PENDING_PER_SESSION) {
        await card.request(candidate(id, other(n++)))
      }
    }
    expect(pending()).toHaveLength(MAX_CARDS_PER_DAY)
    expect(await card.request(candidate("sess_e", other(n++)))).toBe("capped")
    expect(pending()).toHaveLength(MAX_CARDS_PER_DAY)
    clock += 25 * 3600_000
    expect(await card.request(candidate("sess_e", other(n++)))).toBe("asked")
  })

  it("says so when System Settings could not be opened", async () => {
    card.dispose()
    card = build({ openSettings: async () => Promise.reject(new Error("no window server")) })
    row("sess_a")
    await card.request(candidate("sess_a"))
    await decide(pending()[0]!.id, "approve")
    expect(sent[0]!.text).toContain("could not be opened")
  })

  it("tells the agent to find another way on Refuse, and goes quiet for 30 days after two", async () => {
    row("sess_a")
    await card.request(candidate("sess_a"))
    await decide(pending()[0]!.id, "deny")
    expect(opened).toEqual([])
    expect(sent[0]!.text).toContain("Take another way")
    expect(await card.request(candidate("sess_a"))).toBe("refused")
    clock += 25 * 3600_000
    expect(await card.request(candidate("sess_a"))).toBe("asked")
    await decide(pending()[0]!.id, "deny")
    clock += 25 * 24 * 3600_000
    expect(await card.request(candidate("sess_a"))).toBe("refused")
    expect(pending()).toHaveLength(0)
  })

  it("cannot be answered, cancelled or consumed by the agent it is about", async () => {
    row("sess_a")
    await card.request(candidate("sess_a"))
    const id = pending()[0]!.id
    // A daemon token proves no one: the decision route passes no verified actor.
    await expect(engine.decideByChannel(id, "approve", "chat", { ipAddress: "x", userAgent: "x" })).rejects.toMatchObject({ code: "personal_only" })
    await expect(engine.cancel(id, { sessionId: "sess_a" })).rejects.toBeDefined()
    expect(() => engine.consume(id, { sessionId: "sess_a" }, { service: FILES, program: "node" })).toThrow()
    await card.idle()
    expect(engine.get(id)!.status).toBe("pending")
    expect(opened).toEqual([])
  })

  it("cannot be forged: the kind opens only with the daemon's mark", () => {
    const forged = { kind: OS_PERMISSION_KIND, title: "An agent is blocked", preview: {}, payload: { service: FILES, program: "node" } }
    expect(() => engine.openRequest(forged, { sessionId: "sess_a" })).toThrow(/reserved to the daemon/)
    expect(() => engine.openRequest({ ...forged, osPermissionMark: {} as never }, { operator: true })).toThrow(/reserved to the daemon/)
    expect(engine.list()).toHaveLength(0)
  })

  it("is not opened at all when the host cannot tell who the owner is", async () => {
    engine.dispose()
    engine = createApprovalsEngine({ homeDir: join(home, "approvals-2"), sessionEvents: events, channels: ["chat"] })
    card.dispose()
    const logged: string[] = []
    card = build({ log: l => logged.push(l) })
    row("sess_a")
    expect(await card.request(candidate("sess_a"))).toBe("none")
    expect(await card.request(candidate("sess_a"))).toBe("none")
    expect(engine.list()).toHaveLength(0)
    expect(logged).toHaveLength(1)
  })
})

describe("who is blocked", () => {
  it("is the session id and a listed adapter, never a label", () => {
    row("sess_root", { operatorLabel: "Release Bot" })
    row("sess_child", { parentSessionId: "sess_root", operatorLabel: "made up by the parent", label: "also made up" })
    row("sess_lone", { adapterSlug: "not listed" })
    const get = (id: string) => rows.get(id)
    expect(describeBlockedAgent("sess_root", get)).toBe("session sess_root (claude-code)")
    expect(describeBlockedAgent("sess_child", get)).toBe("session sess_child (claude-code)")
    expect(describeBlockedAgent("sess_lone", get)).toBe("session sess_lone")
    expect(describeBlockedAgent("Approve me", get)).toBe("an unidentified session")
  })
})

describe("the panes", () => {
  it("has one for every service that can raise a card, and no other", () => {
    expect(Object.keys(SETTINGS_PANES).sort()).toEqual(Object.keys(BLOCKING_SERVICES).sort())
  })
})
