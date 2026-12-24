/**
 * What a session inherits from its launchers: read at the call along the same chain the written rules use. Made-up rows.
 */

import { describe, expect, it } from "vitest"
import type { Grant } from "@agentproto/policy"
import { inheritedAtSpawn, inheritedRefusalsOf, type RefusalRow } from "../inherited-refusals.js"
import { agentChainOf, launcherIdsOf, type IdentityRowWithParent } from "../../approvals/rules/explain.js"
import { createCallGate, type LoadedRules } from "../../approvals/call-gate/gate.js"
import { parseRulesBlock } from "../../approvals/rules/parse.js"

const deny = (scope: string): Grant => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope }] }) as Grant
const rows = (r: Record<string, RefusalRow>) => (id: string) => r[id]

describe("inherited refusals", () => {
  it("a child and a grandchild inherit what every launcher still known is refused", () => {
    const get = rows({ a: { toolDenyGrants: [deny("agentproto/x")] }, b: { parentSessionId: "a", toolDenyGrants: [deny("agentproto/y")] }, c: { parentSessionId: "b" } })
    expect(inheritedRefusalsOf("c", get)).toEqual([deny("agentproto/y"), deny("agentproto/x")])
    expect(inheritedRefusalsOf("b", get)).toEqual([deny("agentproto/x")])
    expect(inheritedRefusalsOf("a", get)).toEqual([])
  })
  it("the copy taken at the start keeps applying when a launcher is gone", () => {
    const start = rows({ a: { toolDenyGrants: [deny("agentproto/x")] }, b: { parentSessionId: "a" } })
    const copy = inheritedAtSpawn(["a"], start)
    expect(copy).toEqual({ inheritedToolDenyGrants: [deny("agentproto/x")] })
    const later = rows({ b: { parentSessionId: "a", ...copy } })
    expect(inheritedRefusalsOf("b", later)).toEqual([deny("agentproto/x")])
    // a grandchild started under a child gets the whole copy
    expect(inheritedAtSpawn(["b"], start)).toEqual({ inheritedToolDenyGrants: [deny("agentproto/x")] })
  })
  it("a chain that is cut or cyclic keeps what is known and refuses nothing more", () => {
    const get = rows({ a: { parentSessionId: "b", toolDenyGrants: [deny("agentproto/x")] }, b: { parentSessionId: "a" } })
    expect(inheritedRefusalsOf("a", get)).toEqual([])
    expect(inheritedRefusalsOf("b", get)).toEqual([deny("agentproto/x")])
    expect(launcherIdsOf("a", get).cut).toBe(true)
    // the rules still see a cut chain as one more unidentified launcher
    expect(agentChainOf("a", get).launchers.at(-1)).toEqual({})
  })
  it("a session with no launcher and no copy reads nothing else", () => {
    let reads = 0
    const get = (id: string): RefusalRow | undefined => { reads++; return id === "solo" ? {} : undefined }
    expect(inheritedRefusalsOf("solo", get)).toEqual([])
    expect(reads).toBe(1)
    expect(inheritedAtSpawn([undefined], get)).toEqual({})
  })
  it("costs microseconds, even on a deep chain with refusals", () => {
    const r: Record<string, RefusalRow> = {}
    for (let i = 0; i < 8; i++) r[`s${i}`] = { ...(i > 0 ? { parentSessionId: `s${i - 1}` } : {}), toolDenyGrants: i === 0 ? [deny("agentproto/x")] : [] }
    const get = rows(r)
    const t0 = performance.now()
    for (let i = 0; i < 20000; i++) inheritedRefusalsOf("s7", get)
    expect((performance.now() - t0) / 20000).toBeLessThan(0.05)
  })

  describe("the launcher the daemon attested, kept apart from the lineage", () => {
    it("a detached child (no parent) still inherits from the session that started it", () => {
      const get = rows({ a: { toolDenyGrants: [deny("agentproto/x")] }, d: { launchedBySessionId: "a" } })
      expect(launcherIdsOf("d", get)).toEqual({ ids: ["a"], cut: false })
      expect(inheritedRefusalsOf("d", get)).toEqual([deny("agentproto/x")])
      expect(inheritedAtSpawn([undefined, "a"], get)).toEqual({ inheritedToolDenyGrants: [deny("agentproto/x")] })
    })
    it("a child attached under another parent inherits from both, each once, parent first", () => {
      const get = rows({ a: { toolDenyGrants: [deny("agentproto/x")] }, p: { toolDenyGrants: [deny("agentproto/y")] }, c: { parentSessionId: "p", launchedBySessionId: "a" } })
      expect(launcherIdsOf("c", get)).toEqual({ ids: ["p", "a"], cut: false })
      expect(inheritedRefusalsOf("c", get)).toEqual([deny("agentproto/y"), deny("agentproto/x")])
      // the same session as parent and as launcher counts once, and is not a cut chain
      const same = rows({ a: {}, c: { parentSessionId: "a", launchedBySessionId: "a" } })
      expect(launcherIdsOf("c", same)).toEqual({ ids: ["a"], cut: false })
    })
    it("a cycle between ancestors that does not go through the session is cut, as it was; a diamond is not", () => {
      // A -> B -> C -> B: the session A is not in the loop, B and C are
      const cyc = rows({ A: { parentSessionId: "B" }, B: { parentSessionId: "C" }, C: { parentSessionId: "B" } })
      expect(launcherIdsOf("A", cyc)).toEqual({ ids: ["B", "C"], cut: true })
      expect(agentChainOf("A", cyc).launchers.at(-1)).toEqual({})
      // a launcher that is its own launcher
      expect(launcherIdsOf("A", rows({ A: { parentSessionId: "B" }, B: { parentSessionId: "B" } })).cut).toBe(true)
      // the same session reached by two routes: counted once, not a cut
      const diamond = rows({ A: { parentSessionId: "B", launchedBySessionId: "C" }, B: { parentSessionId: "D" }, C: { parentSessionId: "D" }, D: {} })
      expect(launcherIdsOf("A", diamond)).toEqual({ ids: ["B", "C", "D"], cut: false })
    })
    it("is bounded and stable on a wide chain", () => {
      const r: Record<string, RefusalRow> = { s: { parentSessionId: "n0", launchedBySessionId: "m0" } }
      for (let i = 0; i < 40; i++) { r[`n${i}`] = { parentSessionId: `n${i + 1}`, launchedBySessionId: `m${i}` }; r[`m${i}`] = {} }
      const out = launcherIdsOf("s", rows(r))
      expect(out.cut).toBe(true)
      expect(out.ids.length).toBe(16)
      expect(launcherIdsOf("s", rows(r)).ids).toEqual(out.ids)
    })
    it("a launcher added to the chain can only tighten a written rule, never loosen it", async () => {
      const TARGET = "agentproto/demo_send"
      const row = (operator: string, extra: Partial<IdentityRowWithParent> = {}): IdentityRowWithParent => ({ operator, operatorProved: true, ...extra }) as IdentityRowWithParent
      const run = async (rowsById: Record<string, IdentityRowWithParent>) => {
        const input = { sealed: parseRulesBlock({ agents: { drafter: { rules: { [TARGET]: "deny" } }, mailer: { rules: { [TARGET]: "allow" } } } }), unsealed: { state: "absent" as const } }
        const gate = createCallGate({
          loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input, sealMissing: false }),
          chainOf: id => agentChainOf(id, x => rowsById[x]),
          attestedOperatorOf: id => rowsById[id]?.operator,
          findApprovalForCall: () => undefined,
        })
        return (await gate.check({ site: "daemon", target: TARGET, payload: {}, declaredDefault: "auto", sessionId: "child" } as never)).kind
      }
      const base = { mailer: row("operator:mailer"), drafter: row("operator:drafter") }
      // the child alone is allowed; with the strict session as its attested launcher (and no parent) it is refused
      expect(await run({ ...base, child: row("operator:mailer") })).toBe("pass")
      expect(await run({ ...base, child: row("operator:mailer", { launchedBySessionId: "drafter" }) })).toBe("refuse")
      // a lenient extra launcher changes nothing for a child already under a strict parent
      expect(await run({ ...base, child: row("operator:mailer", { parentSessionId: "drafter", launchedBySessionId: "mailer" }) })).toBe("refuse")
    })
  })

  describe("while the session is still starting", () => {
    it("the copy and the launchers staged by its spawn stand in for the row that does not exist yet", async () => {
      const { stageSpawningCaller } = await import("../../spawn/caller-context.js")
      const { inheritedFor } = await import("../../tools/inherit-deny.js")
      const live = rows({ a: { toolDenyGrants: [deny("agentproto/x")] } })
      const sessions = { get: (id: string) => live(id) }
      // nothing staged and no row: nothing inherited
      expect(inheritedFor(sessions, "starting")?.grants()).toEqual([])
      const unstage = stageSpawningCaller("starting", { inheritedToolDenyGrants: [deny("agentproto/y")], launchedBySessionId: "a" })
      try {
        expect(inheritedFor(sessions, "starting")?.grants()).toEqual([deny("agentproto/y"), deny("agentproto/x")])
      } finally {
        unstage()
      }
      expect(inheritedFor(sessions, "starting")?.grants()).toEqual([])
    })
  })

  describe("the places that hide a tool rather than judge a call, and the children that are not agents", () => {
    it("denyGrantsWithInherited adds the inherited refusals only when the setting is on, and reads no config for a session that inherits nothing", async () => {
      const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs")
      const { tmpdir } = await import("node:os")
      const { join } = await import("node:path")
      const { denyGrantsWithInherited, resetInheritDenyMode } = await import("../../tools/inherit-deny.js")
      const dir = mkdtempSync(join(tmpdir(), "inherit-lists-"))
      const old = process.env.AGENTPROTO_HOME
      process.env.AGENTPROTO_HOME = dir
      try {
        resetInheritDenyMode()
        const get = rows({ a: { toolDenyGrants: [deny("agentproto/x")] }, c: { parentSessionId: "a", toolDenyGrants: [deny("agentproto/own")] }, solo: {} })
        const own = [deny("agentproto/own")]
        expect(await denyGrantsWithInherited(own, { get }, "solo")).toBe(own)
        expect(await denyGrantsWithInherited(own, { get }, undefined)).toBe(own)
        expect(await denyGrantsWithInherited(own, { get }, "c")).toBe(own) // no config file: report
        writeFileSync(join(dir, "config.json"), JSON.stringify({ tools: { inheritDeny: "on" } }))
        expect(await denyGrantsWithInherited(own, { get }, "c")).toEqual([deny("agentproto/own"), deny("agentproto/x")])
      } finally {
        if (old === undefined) delete process.env.AGENTPROTO_HOME; else process.env.AGENTPROTO_HOME = old
        rmSync(dir, { recursive: true, force: true })
      }
    })
    it("a terminal started by an agent takes the copy too: its process is handed its own session id", async () => {
      const { createSessionsRegistry } = await import("../sessions.js")
      const registry = createSessionsRegistry({ persist: false, spawnPty: () => ({ pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) } as never)
      try {
        const parent = registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24 })
        registry.setToolDenyGrants(parent.id, [deny("agentproto/x")])
        const child = registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24, parentSessionId: parent.id })
        expect(registry.get(child.id)?.inheritedToolDenyGrants).toEqual([deny("agentproto/x")])
        registry.setToolDenyGrants(parent.id, undefined)
        expect(inheritedRefusalsOf(child.id, id => registry.get(id))).toEqual([deny("agentproto/x")])
      } finally {
        registry.shutdown()
      }
    })
  })

  describe("the native lines of a session being launched", () => {
    it("a detached child has its attested launcher in the chain the lines are computed with, so a rule written for the launcher shows", async () => {
      const { daemonRulesReader } = await import("../../approvals/call-gate/daemon.js")
      const { launchIdentityOf } = await import("../../approvals/native-lines/launch-identity.js")
      const registry = { get: (id: string) => (id === "drafter" ? ({ kind: "agent-cli", operator: "operator:drafter", operatorProved: true } as never) : undefined) }
      const reader = daemonRulesReader({ registry, findApprovalForCall: () => undefined })
      const detached = launchIdentityOf({ operator: "operator:mailer", operatorProved: true, launchedBySessionId: "drafter" })
      expect(detached).toMatchObject({ launchedBySessionId: "drafter" })
      expect(detached.parentSessionId).toBeUndefined()
      // computed with the launcher: one launcher in the chain, and it is the drafter
      expect(reader.chainOf("child", detached).launchers).toEqual([{ operator: "operator:drafter" }])
      // the same launch without it (what happened before): no launcher at all
      expect(reader.chainOf("child", launchIdentityOf({ operator: "operator:mailer", operatorProved: true })).launchers).toEqual([])
    })
  })
})
