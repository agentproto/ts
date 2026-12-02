/**
 * Reactions on declared app events and the `on:` map of app-bundled agents
 * (AIP-71 amendment): registration, the generic support entry, the scanner and
 * an end to end run from the app's MCP server emission to the delivered message.
 */

import { afterEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"

import { createAppEventRouter } from "../app-events.js"
import { createSessionEventBus } from "../session-event-bus.js"
import {
  createActionRegistry,
  createAgentOnScanner,
  createReactionReceiptStore,
  createReactionRunner,
  createReactionWiring,
  createSessionMessageAction,
  effectiveEventUrgency,
  hostEventRegistrations,
  resolveAgentOnBindings,
  type ScannedApp,
} from "../action-hooks/index.js"
import { toReactionBinding, appEventSupport } from "../action-hooks/reaction-bindings.js"
import { encodeEventSegment } from "../action-hooks/reaction-runner.js"

const EVENT = "app:@acme/app/run-ended"
const DECLARED = [
  { name: "run-ended", description: "A run finished." },
  { name: "needs-attention", description: "Wants a human.", urgency: "interrupt" as const },
]

const dirs: string[] = []
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeBundledAgent(on: string[]): ScannedApp {
  const dir = join(tmp("app-agent-"), "reviewer")
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "AGENT.md")
  writeFileSync(
    path,
    ["---", "schema: agent/v1", 'id: "reviewer"', "description: Reviewer", "model: test-model", ...on, "---", "", "Review."].join("\n") + "\n",
  )
  return { appId: "@acme/app", events: DECLARED, agents: [{ id: "reviewer", path }] }
}

const ON = ["on:", `  "${EVENT}":`, "    action: session:message", "    inputs:", "      to: sess-1"]

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition")
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe("app event registrations", () => {
  it("registers the declared events of installed apps next to the host list", () => {
    const names = hostEventRegistrations([{ appId: "@acme/app", events: DECLARED }]).map(r => r.event)
    expect(names).toContain(EVENT)
    expect(names).toContain("app:@acme/app/needs-attention")
    expect(names).toContain("agentproto:session-completed")
    // uninstall: the registrations disappear with the app
    expect(hostEventRegistrations([]).map(r => r.event)).not.toContain(EVENT)
  })

  it("accepts an app event in an on map only when an app declares it", () => {
    const hostEvents = hostEventRegistrations([{ appId: "@acme/app", events: DECLARED }])
    const bindings = resolveAgentOnBindings("reviewer", { [EVENT]: "session:message" }, { hostEvents, appId: "@acme/app" })
    expect(bindings.map(b => b.bindingId)).toEqual(["app/@acme/app/reviewer/0"])
    expect(() => resolveAgentOnBindings("reviewer", { "app:@acme/app/nope": "session:message" }, { hostEvents })).toThrow(
      /host-specific/,
    )
    // without the app registrations, the same name is refused (fails on a host with the static list only)
    expect(() => resolveAgentOnBindings("reviewer", { [EVENT]: "session:message" })).toThrow()
  })
})

describe("app event reaction support", () => {
  it("uses the eventId as occurrence and projects name, appId and data", () => {
    const support = appEventSupport(EVENT)
    const ev = { type: "app:event" as const, appId: "@acme/app", name: "run-ended", eventId: "e1", urgency: "next-turn" as const, data: { n: 1 }, ts: "t" }
    expect(support.occurrenceIdOf(ev)).toBe("e1")
    expect(support.project(ev, () => undefined)).toEqual({ name: "run-ended", appId: "@acme/app", data: { n: 1 } })
    expect(support.occurrenceIdOf({ ...ev, name: "needs-attention" })).toBeUndefined()
  })

  it("refuses a binding on a name no installed app declares", () => {
    const registry = createActionRegistry([createSessionMessageAction({ dispatchTool: async () => ({}) })])
    const [resolved] = resolveAgentOnBindings(
      "reviewer",
      { [EVENT]: "session:message" },
      { hostEvents: hostEventRegistrations([{ appId: "@acme/app", events: DECLARED }]), appId: "@acme/app" },
    )
    const deps = { registry, dispatchTool: async () => ({}), getSessionFacts: () => undefined, workspaceRoot: "/tmp" }
    expect(toReactionBinding(resolved!, deps).ok).toBe(false)
    expect(toReactionBinding(resolved!, { ...deps, declaredAppEvents: () => new Set<string>() }).ok).toBe(false)
    const ok = toReactionBinding(resolved!, { ...deps, declaredAppEvents: () => new Set([EVENT]) })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.binding.busType).toBe("app:event")
  })

  it("escapes the event segment of the receipt key", () => {
    expect(encodeEventSegment(EVENT)).toBe("app:@acme%2Fapp%2Frun-ended")
    expect(encodeEventSegment("a%b/c")).toBe("a%25b%2Fc")
  })

  it("lowers urgency, never raises it", () => {
    expect(effectiveEventUrgency("steer", "fyi")).toBe("fyi")
    expect(effectiveEventUrgency("next-turn", "interrupt")).toBe("next-turn")
    expect(effectiveEventUrgency("steer", undefined)).toBe("steer")
  })
})

describe("app-bundled agent scanner", () => {
  it("reads the on map of an agent bundled in an installed app", async () => {
    const app = writeBundledAgent(ON)
    const scanner = createAgentOnScanner({ workspace: tmp("ws-"), apps: () => [app], log: () => {} })
    const result = await scanner.rescan()
    expect(result.errors).toEqual([])
    expect(result.bindings.map(b => b.bindingId)).toEqual(["app/@acme/app/reviewer/0"])
    // the app is uninstalled: its bindings go away
    const gone = createAgentOnScanner({ workspace: tmp("ws-"), apps: () => [], log: () => {} })
    expect((await gone.rescan()).bindings).toEqual([])
  })

  it("reports an app agent whose on map names an undeclared event", async () => {
    const app = writeBundledAgent(["on:", '  "app:@acme/app/nope": session:message'])
    const scanner = createAgentOnScanner({ workspace: tmp("ws-"), apps: () => [app], log: () => {} })
    const result = await scanner.rescan()
    expect(result.bindings).toEqual([])
    expect(result.errors).toHaveLength(1)
  })
})

describe("app event reactions end to end", () => {
  it("fires once per eventId, at the declared urgency, and drops an undeclared name", async () => {
    const app = writeBundledAgent(ON)
    const bus = createSessionEventBus()
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    const dispatchTool = async (name: string, inputs: Record<string, unknown>) => {
      calls.push({ name, inputs })
      return { content: [{ text: "sent" }] }
    }
    const store = createReactionReceiptStore({
      filePath: join(tmp("receipts-"), "receipts.json"),
      debounceMs: 60_000,
      log: () => {},
    })
    const runner = createReactionRunner({ bus, store, bindings: [], log: () => {} })
    const scanner = createAgentOnScanner({ workspace: tmp("ws-"), apps: () => [app], log: () => {} })
    const wiring = createReactionWiring({
      runner,
      builtin: [],
      eventBindings: () => [],
      agentBindings: () => scanner.current(),
      conversion: {
        registry: createActionRegistry([createSessionMessageAction({ dispatchTool })]),
        dispatchTool,
        getSessionFacts: () => undefined,
        workspaceRoot: "/tmp",
        declaredAppEvents: () => new Set([EVENT]),
      },
      log: () => {},
    })
    await scanner.rescan()
    expect(wiring.refresh().active).toEqual(["app/@acme/app/reviewer/0"])
    runner.start()

    const drops: string[] = []
    const router = createAppEventRouter({
      declared: id => (id === "@acme/app" ? DECLARED : undefined),
      publish: ev => bus.emit(ev),
      onDrop: d => drops.push(d.reason),
    })
    try {
      expect(router.accept("@acme/app", { eventId: "e1", name: "run-ended", data: { score: 3 } })).toBe(true)
      // the same eventId again is dropped by the router; a re-emitted bus event is deduped by the receipt
      expect(router.accept("@acme/app", { eventId: "e1", name: "run-ended", data: {} })).toBe(false)
      bus.emit({ type: "app:event", appId: "@acme/app", name: "run-ended", eventId: "e1", urgency: "next-turn", data: {}, ts: "t" })
      expect(router.accept("@acme/app", { eventId: "e2", name: "undeclared", data: {} })).toBe(false)
      await waitFor(() => calls.length >= 1)
      await new Promise(resolve => setTimeout(resolve, 50))

      expect(calls).toHaveLength(1)
      expect(calls[0]!.name).toBe("message_send")
      expect(calls[0]!.inputs).toMatchObject({ to: "sess-1", urgency: "next-turn" })
      expect(String(calls[0]!.inputs.text)).toContain('{"score":3}')
      expect(drops).toEqual(["duplicate", "undeclared"])
      const keys = store.rows().map(r => r.receiptKey)
      expect(keys).toEqual(["host/app:@acme%2Fapp%2Frun-ended/e1/app/@acme/app/reviewer/0"])
    } finally {
      runner.stop()
    }
  })
})
