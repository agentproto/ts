/**
 * Action gate: observe never changes a call and journals what enforce would
 * refuse; enforce refuses it; a declared no-effect tool passes in both modes;
 * the native, imported and app sites all call the same `decide`.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { ToolHandle } from "@agentproto/tool"

import {
  ActionRegistry,
  aggregateActionJournal,
  createActionGate,
  createDefaultActionRegistry,
  createFileActionJournal,
  readActionReport,
  type ActionGate,
  type ActionJournalEntry,
  type ActionGateMode,
} from "../permissions/action-gate.js"
import { READ_ONLY_NATIVE_TOOLS } from "../permissions/default-action-declarations.js"
import { authorizeAppTool } from "../apps/tool-approval.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"
import { readOnlyHintOf, withToolDenyGate } from "../tools/tool-deny-gate.js"

function memoryGate(mode: ActionGateMode, registry = new ActionRegistry()) {
  const entries: ActionJournalEntry[] = []
  const gate = createActionGate({ mode, registry, journal: { append: e => entries.push(e) } })
  return { gate, entries, registry }
}

const fakeServer = () => {
  const handlers = new Map<string, (...a: unknown[]) => unknown>()
  const register = (name: string, ...rest: unknown[]) => void handlers.set(name, rest[rest.length - 1] as (...a: unknown[]) => unknown)
  const server = { tool: register, registerTool: register }
  return { server: server as unknown as McpServer, handlers }
}

const guardFor = (gate: ActionGate) =>
  createImportedCallGuard({
    registry: { get: () => undefined, requestToolPermission: vi.fn() } as never,
    workspace: tmpdir(),
    actionGate: gate,
  })

const appTool = (mutates: string[]) =>
  ({ id: "post.tool", name: "Post", version: "1", approval: "auto", mutates }) as unknown as ToolHandle

describe("decision", () => {
  it("observe: an unclassified call is allowed and journaled would_deny", () => {
    const { gate, entries } = memoryGate("observe")
    const d = gate.decide({ site: "imported", tool: "mail/send", callerSessionId: "s1" })
    expect(d.verdict).toBe("allow")
    expect(d.wouldDeny).toBe(true)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: "would_deny", site: "imported", tool: "mail/send", session: "s1", mode: "observe" })
    expect(entries[0]?.reason).toContain("unclassified")
  })

  it("enforce: the same call is denied and journaled deny", () => {
    const { gate, entries } = memoryGate("enforce")
    const d = gate.decide({ site: "imported", tool: "mail/send" })
    expect(d.verdict).toBe("deny")
    expect(entries[0]?.kind).toBe("deny")
  })

  it("a declared no-effect tool passes in both modes, journal untouched", () => {
    for (const mode of ["observe", "enforce"] as const) {
      const { gate, entries, registry } = memoryGate(mode)
      registry.declare({ tool: "mail/list", action: "mail:read", effect: "none" })
      expect(gate.decide({ site: "imported", tool: "mail/list" }).verdict).toBe("allow")
      expect(entries).toHaveLength(0)
    }
  })

  it("a declared effect asks, an exact declaration beats a prefix", () => {
    const { gate, registry } = memoryGate("enforce")
    registry.declare({ tool: "mail/*", action: "mail:any", effect: "effect" })
    registry.declare({ tool: "mail/list", action: "mail:read", effect: "none" })
    expect(gate.decide({ site: "imported", tool: "mail/send" })).toMatchObject({ verdict: "ask", action: "mail:any" })
    expect(gate.decide({ site: "imported", tool: "mail/list" }).verdict).toBe("allow")
  })

  it("a deny grant refuses in observe too", () => {
    const { gate } = memoryGate("observe")
    expect(gate.decide({ site: "native", tool: "agentproto/x", grantRefusal: "denied" })).toMatchObject({ verdict: "deny", source: "grant" })
  })

  it("a readOnlyHint classifies an undeclared tool as no effect, in both modes", () => {
    for (const mode of ["observe", "enforce"] as const) {
      const { gate, entries } = memoryGate(mode)
      expect(gate.decide({ site: "imported", tool: "mail/list", readOnlyHint: true })).toMatchObject({
        verdict: "allow",
        classification: "read-only-hint",
      })
      expect(entries).toHaveLength(0)
    }
  })

  it("an entry without a hint carries classification unclassified; readOnlyHint false is not a hint", () => {
    const { gate, entries } = memoryGate("observe")
    gate.decide({ site: "imported", tool: "mail/send", readOnlyHint: false })
    expect(entries[0]?.classification).toBe("unclassified")
  })

  it("declared classifications are told apart", () => {
    const { gate, registry } = memoryGate("observe")
    registry.declare({ tool: "m/r", action: "a:r", effect: "none" }).declare({ tool: "m/w", action: "a:w", effect: "effect" })
    expect(gate.decide({ site: "imported", tool: "m/r" }).classification).toBe("declared-none")
    expect(gate.decide({ site: "imported", tool: "m/w" }).classification).toBe("declared-effect")
  })

  it("the default registry lists read-only native tools and not the others", () => {
    const gate = createActionGate({ mode: "enforce" })
    expect(gate.decide({ site: "native", tool: "agentproto/session_list" }).verdict).toBe("allow")
    expect(gate.decide({ site: "native", tool: "agentproto/cron_create" }).verdict).toBe("deny")
    expect(createDefaultActionRegistry().list()).toHaveLength(READ_ONLY_NATIVE_TOOLS.length)
  })

  it("defaults to observe", () => {
    expect(createActionGate().mode).toBe("observe")
  })
})

describe("the three sites share the decision", () => {
  it("native: observe passes and journals, enforce refuses", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const { gate, entries } = memoryGate(mode)
      const { server, handlers } = fakeServer()
      const handler = vi.fn(() => "ran")
      ;(withToolDenyGate(server, [], "s1", gate) as unknown as { tool: (n: string, h: unknown) => void }).tool("cron_create", handler)
      const out = await handlers.get("cron_create")!()
      if (mode === "observe") {
        expect(out).toBe("ran")
        expect(entries[0]).toMatchObject({ kind: "would_deny", site: "native", tool: "agentproto/cron_create" })
      } else {
        expect(handler).not.toHaveBeenCalled()
        expect(JSON.stringify(out)).toContain("unclassified")
      }
    }
  })

  it("imported: observe allows and journals, enforce refuses", async () => {
    const obs = memoryGate("observe")
    expect((await guardFor(obs.gate)({ alias: "mail", toolName: "send", args: {} })).allow).toBe(true)
    expect(obs.entries[0]).toMatchObject({ kind: "would_deny", site: "imported", tool: "mail/send" })
    const enf = memoryGate("enforce")
    expect(await guardFor(enf.gate)({ alias: "mail", toolName: "send", args: {} })).toMatchObject({ allow: false })
  })

  it("app: a mutating undeclared tool is journaled in observe and refused in enforce; no-mutation passes", async () => {
    const obs = memoryGate("observe")
    await expect(authorizeAppTool(appTool(["post"]), "a", {}, { actionGate: obs.gate })).resolves.toBeUndefined()
    expect(obs.entries[0]).toMatchObject({ kind: "would_deny", site: "app", tool: "app:a/post.tool" })
    const enf = memoryGate("enforce")
    await expect(authorizeAppTool(appTool(["post"]), "a", {}, { actionGate: enf.gate })).rejects.toThrow(/unclassified/)
    await expect(authorizeAppTool(appTool([]), "a", {}, { actionGate: enf.gate })).resolves.toBeUndefined()
  })

  it("native: readOnlyHint in registerTool config or tool() annotations passes unjournaled; none is journaled unclassified", async () => {
    expect(readOnlyHintOf([{ description: "x", annotations: { readOnlyHint: true } }])).toBe(true)
    expect(readOnlyHintOf(["desc", { a: 1 }, { readOnlyHint: true }])).toBe(true)
    expect(readOnlyHintOf(["desc", {}])).toBeUndefined()
    const { gate, entries } = memoryGate("enforce")
    const { server, handlers } = fakeServer()
    const wrapped = withToolDenyGate(server, [], "s1", gate) as unknown as {
      registerTool: (n: string, c: unknown, h: unknown) => void
      tool: (n: string, ...r: unknown[]) => void
    }
    wrapped.registerTool("reader", { annotations: { readOnlyHint: true } }, () => "ok")
    wrapped.tool("reader2", "desc", {}, { readOnlyHint: true }, () => "ok")
    wrapped.registerTool("writer", { description: "w" }, () => "ok")
    expect(await handlers.get("reader")!()).toBe("ok")
    expect(await handlers.get("reader2")!()).toBe("ok")
    expect(JSON.stringify(await handlers.get("writer")!())).toContain("unclassified")
    expect(entries.map(e => [e.tool, e.classification])).toEqual([["agentproto/writer", "unclassified"]])
  })

  it("imported: the cached readOnlyHint lets a read tool through in enforce", async () => {
    const { gate } = memoryGate("enforce")
    const guard = createImportedCallGuard({
      registry: { get: () => undefined, requestToolPermission: vi.fn() } as never,
      workspace: tmpdir(),
      actionGate: gate,
      readOnlyHint: (_a, t) => (t === "list" ? true : undefined),
    })
    expect((await guard({ alias: "mail", toolName: "list", args: {} })).allow).toBe(true)
    expect((await guard({ alias: "mail", toolName: "send", args: {} })).allow).toBe(false)
  })

  it("every site calls the same decide", async () => {
    const decide = vi.fn(() => ({ verdict: "allow" as const, mode: "observe" as const, wouldDeny: false }))
    const gate: ActionGate = { mode: "observe", registry: new ActionRegistry(), decide }
    const { server, handlers } = fakeServer()
    ;(withToolDenyGate(server, [], "s1", gate) as unknown as { tool: (n: string, h: unknown) => void }).tool("t", () => 1)
    await handlers.get("t")!()
    await guardFor(gate)({ alias: "a", toolName: "t", args: {} })
    await authorizeAppTool(appTool([]), "a", {}, { actionGate: gate })
    expect((decide.mock.calls as unknown as Array<[{ site: string }]>).map(c => c[0].site)).toEqual(["native", "imported", "app"])
  })
})

describe("journal and report", () => {
  let dir = ""
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "action-gate-"))))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("writes JSONL that the report reads back", async () => {
    const path = join(dir, "action-decisions.jsonl")
    const gate = createActionGate({ mode: "observe", journal: createFileActionJournal(path) })
    gate.decide({ site: "imported", tool: "mail/send" })
    gate.decide({ site: "native", tool: "agentproto/cron_create" })
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2)
    const report = await readActionReport(60_000, { path })
    expect(report.total).toBe(2)
    expect(report.byKind).toEqual({ would_deny: 2 })
    expect(report.byTool["mail/send"]).toBe(1)
  })

  it("writes a repeated entry once per window", () => {
    const path = join(dir, "dedupe.jsonl")
    const gate = createActionGate({ mode: "observe", journal: createFileActionJournal(path) })
    for (let i = 0; i < 5; i++) gate.decide({ site: "imported", tool: "mail/send", callerSessionId: "s1" })
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1)
  })

  it("rotates to .1 at the size limit, keeps one generation, and the report reads both", async () => {
    const path = join(dir, "rot.jsonl")
    const j = createFileActionJournal(path, { maxBytes: 400, dedupeMs: 0 })
    const gate = createActionGate({ mode: "observe", journal: j })
    for (let i = 0; i < 12; i++) gate.decide({ site: "imported", tool: `mail/send${i}` })
    expect(existsSync(`${path}.1`)).toBe(true)
    expect(existsSync(`${path}.2`)).toBe(false)
    const live = readFileSync(path, "utf8").trim().split("\n").length
    expect(live).toBeGreaterThan(0)
    expect(readFileSync(path, "utf8").length).toBeLessThanOrEqual(400)
    const report = await readActionReport(60_000, { path })
    expect(report.total).toBe(live + readFileSync(`${path}.1`, "utf8").trim().split("\n").length)
    expect(report.total).toBeGreaterThan(live)
    // still writing after a rotation: the newest tool is in the report
    expect(report.byTool["mail/send11"]).toBe(1)
  })

  it("streams a large journal in chunks and keeps bounded recent", async () => {
    const path = join(dir, "large.jsonl")
    const now = Date.now()
    const lines: string[] = []
    for (let i = 0; i < 1500; i++) {
      lines.push(JSON.stringify({ t: new Date(now - 1000 + i).toISOString(), kind: "would_deny", site: "imported", tool: `mail/send${i % 3}`, reason: "r" }))
    }
    // a line larger than one read chunk (64 KiB) so a chunk boundary falls inside it
    const bigReason = "x".repeat(70 * 1024)
    lines.push(JSON.stringify({ t: new Date(now - 10).toISOString(), kind: "deny", site: "native", tool: "agentproto/big", reason: bigReason }))
    writeFileSync(path, lines.join("\n") + "\n")
    const report = await readActionReport(60_000, { path, now })
    expect(report.total).toBe(1501)
    expect(report.byKind).toEqual({ would_deny: 1500, deny: 1 })
    expect(report.bySite).toEqual({ imported: 1500, native: 1 })
    expect(report.byTool["mail/send0"]).toBe(500)
    expect(report.byTool["mail/send1"]).toBe(500)
    expect(report.byTool["mail/send2"]).toBe(500)
    expect(report.byTool["agentproto/big"]).toBe(1)
    expect(report.recent).toHaveLength(50)
    expect(report.recent[report.recent.length - 1]?.tool).toBe("agentproto/big")
  })

  it("returns an empty report when the journal and its rotation are absent", async () => {
    const path = join(dir, "missing.jsonl")
    const report = await readActionReport(60_000, { path })
    expect(report).toEqual({ windowMs: 60_000, total: 0, byKind: {}, bySite: {}, byTool: {}, recent: [] })
  })

  it("ignores torn/malformed lines and entries outside the window when reading files", async () => {
    const path = join(dir, "torn.jsonl")
    const now = Date.now()
    const old = JSON.stringify({ t: "2000-01-01T00:00:00Z", kind: "would_deny", site: "app", tool: "old", reason: "" })
    const good = JSON.stringify({ t: new Date(now - 10).toISOString(), kind: "would_deny", site: "app", tool: "new", reason: "" })
    const noTool = JSON.stringify({ t: new Date(now - 10).toISOString(), kind: "would_deny", site: "app", reason: "" })
    writeFileSync(path, `${old}\n{torn\n${noTool}\n${good}\n`)
    const report = await readActionReport(60_000, { path, now })
    expect(report.total).toBe(1)
    expect(report.byTool).toEqual({ new: 1 })
    expect(report.recent.map((e) => e.tool)).toEqual(["new"])
  })

  it("skips torn lines and entries outside the window", () => {
    const old = JSON.stringify({ t: "2000-01-01T00:00:00Z", kind: "would_deny", site: "app", tool: "x", reason: "" })
    expect(aggregateActionJournal(`${old}\n{torn`, 60_000).total).toBe(0)
  })
})
