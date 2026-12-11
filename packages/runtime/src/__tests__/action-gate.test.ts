/**
 * Action gate: observe never changes a call and journals what enforce would
 * refuse; enforce refuses it; a declared no-effect tool passes in both modes;
 * the native, imported and app sites all call the same `decide`.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { ToolHandle } from "@agentproto/tool"

import {
  ActionRegistry,
  aggregateActionJournal,
  createActionGate,
  createFileActionJournal,
  readActionReport,
  type ActionGate,
  type ActionJournalEntry,
  type ActionGateMode,
} from "../action-gate.js"
import { authorizeAppTool } from "../app-tool-approval.js"
import { createImportedCallGuard } from "../imported-call-gate.js"
import { withToolDenyGate } from "../tool-deny-gate.js"

function memoryGate(mode: ActionGateMode, registry = new ActionRegistry()) {
  const entries: ActionJournalEntry[] = []
  const gate = createActionGate({ mode, registry, journal: { append: e => entries.push(e) } })
  return { gate, entries, registry }
}

const fakeServer = () => {
  const handlers = new Map<string, (...a: unknown[]) => unknown>()
  const server = { tool: (name: string, handler: (...a: unknown[]) => unknown) => void handlers.set(name, handler) }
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

  it("writes JSONL that the report reads back", () => {
    const path = join(dir, "action-decisions.jsonl")
    const gate = createActionGate({ mode: "observe", journal: createFileActionJournal(path) })
    gate.decide({ site: "imported", tool: "mail/send" })
    gate.decide({ site: "native", tool: "agentproto/cron_create" })
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2)
    const report = readActionReport(60_000, { path })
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

  it("skips torn lines and entries outside the window", () => {
    const old = JSON.stringify({ t: "2000-01-01T00:00:00Z", kind: "would_deny", site: "app", tool: "x", reason: "" })
    expect(aggregateActionJournal(`${old}\n{torn`, 60_000).total).toBe(0)
  })
})
