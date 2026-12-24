import type { IncomingMessage } from "node:http"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, describe, expect, it } from "vitest"

import { createEventRing, type EventRing } from "../../../event-ring.js"
import { isolationInputOf } from "../../../http/edge.js"
import { runWithProof } from "../../../operator-proof/context.js"
import type { CallerProof } from "../../../operator-proof/caller.js"
import { registerOrchestrationTools } from "../../../orchestration/orchestration-tools.js"
import { createSessionEventBus, type SessionEvent, type SessionEventBus, type SessionEventType } from "../../../sessions/event-bus.js"
import { createSessionsRegistry } from "../../../sessions/sessions.js"
import { installIsolation, installRunApps, runWithReach } from "../reach.js"
import { labelOfApp, readIsolationSetting } from "../settings.js"

const RULES = "@acme/rules-desk"
const OTHER = "@acme/other-desk"
const PORT = 4711
const registry = {
  getApp: (id: string) => ([RULES, OTHER].includes(id) ? {} : undefined),
  getRun: () => undefined,
  listApps: () => [{ appId: RULES, dir: "/apps/rules" }, { appId: OTHER, dir: "/apps/other" }],
}
const input = (ids: unknown) => isolationInputOf(registry, { setting: readIsolationSetting({ isolated: ids }) })
const own = (id: string) => `http://${labelOfApp(id)}.localhost:${PORT}`
const req = (origin?: string) => ({ headers: origin === undefined ? {} : { origin }, socket: { localPort: PORT } }) as unknown as IncomingMessage
const operator: CallerProof = { kind: "operator" }
const MARK = "MARK-OF-THE-APP"
const TS = "2026-12-24T10:00:00.000Z"

const runOwner: Record<string, string | undefined> = { "run-rules": RULES, "run-other": OTHER, "run-plain": undefined }
const restores: Array<() => void> = []
afterEach(() => { while (restores.length) restores.pop()!() })

/** One event of every type that carries an app's content, and one that does not. */
const events = (): SessionEvent[] => [
  { type: "session:turn-end", sessionId: "s1", awaitingInput: false, ts: TS },
  { type: "workflow:approval-requested", runId: "run-rules", approvalId: "a1", stepId: "st", prompt: MARK, approvers: ["x"], requestedAt: TS, ts: TS },
  { type: "workflow:approval-resolved", runId: "run-rules", approvalId: "a1", stepId: "st", approved: true, who: "w", note: MARK, ts: TS },
  { type: "workflow:suspended", runId: "run-rules", stepId: "st", reason: "input-required", prompt: MARK, schema: { mark: MARK }, ts: TS },
  { type: "workflow:suspend-resumed", runId: "run-rules", stepId: "st", ts: TS },
  { type: "workflow:gate-report", runId: "run-rules", stepId: "st", ok: true, exitCode: 0, report: { mark: MARK }, attempt: 1, ts: TS },
  { type: "app:event", appId: RULES, name: "n", eventId: "e1", urgency: "next-turn", data: { mark: MARK }, ts: TS },
  { type: "app:event", appId: OTHER, name: "n", eventId: "e2", urgency: "next-turn", data: { shown: true }, ts: TS },
  { type: "workflow:approval-requested", runId: "run-other", approvalId: "a2", stepId: "st", prompt: "other-prompt", approvers: [], requestedAt: TS, ts: TS },
  { type: "workflow:suspended", runId: "run-plain", stepId: "st", prompt: "plain-prompt", ts: TS },
  { type: "workflow:suspended", runId: "run-gone", stepId: "st", prompt: "gone-prompt", ts: TS },
]

interface Poll { events: Array<{ type: string }>; nextCursor: number }
async function rig(emit: SessionEvent[] = events()): Promise<{ client: Client; ring: EventRing; bus: SessionEventBus }> {
  const bus = createSessionEventBus()
  const ring = createEventRing()
  ring.wire(bus)
  for (const ev of emit) bus.emit(ev)
  const server = new McpServer({ name: "s", version: "0.0.0" })
  registerOrchestrationTools(server, { registry: createSessionsRegistry({ persist: false }), sessionEvents: createSessionEventBus(), eventRing: ring })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  const client = new Client({ name: "c", version: "0.0.0" })
  await client.connect(a)
  return { client, ring, bus }
}
const rawPoll = async (client: Client, args: Record<string, unknown>): Promise<string> => {
  const r = await client.callTool({ name: "session_events_poll", arguments: args })
  const block = ("content" in r && Array.isArray(r.content) ? r.content[0] : undefined) as { text?: string } | undefined
  return block?.text ?? ""
}
/** Poll as one HTTP request: an `Origin` or none, and a proof. */
const pollAs = async (client: Client, origin: string | undefined, proof: CallerProof | undefined, args: Record<string, unknown> = { since: 0 }): Promise<{ raw: string; page: Poll }> => {
  const raw = await runWithReach(req(origin), () => (proof ? runWithProof({ current: () => proof }, () => rawPoll(client, args)) : rawPoll(client, args)))
  return { raw, page: JSON.parse(raw) as Poll }
}
const isolate = (ids: unknown = [RULES]) => {
  restores.push(installIsolation(input(ids)), installRunApps(id => runOwner[id]))
}
const types = (p: Poll): string[] => p.events.map(e => e.type)

describe("session_events_poll while an app is served on its own origin", () => {
  it("with no app isolated, the page is the ring's, byte for byte, for any caller and any limit", async () => {
    restores.push(installRunApps(id => runOwner[id]))
    const { client, ring } = await rig([...events(), { type: "cron:fired", jobId: "job-1", ts: TS }])
    const cases: Array<{ since: number; limit?: number; types?: SessionEventType[] }> = [{ since: 0 }, { since: 0, limit: 3 }, { since: 4, limit: 200 }, { since: 0, types: ["cron:fired"] }]
    for (const args of cases) {
      const want = ring.since(args.since, { ...(args.limit !== undefined ? { limit: args.limit } : {}), ...(args.types !== undefined ? { types: args.types } : {}) })
      // A filtered page is not empty, so the comparison below compares something.
      if (args.types !== undefined) expect(want.events.map(e => e.type)).toEqual(["cron:fired"])
      for (const [origin, proof] of [[undefined, operator], ["http://other.example", undefined], [undefined, undefined]] as const) {
        expect((await pollAs(client, origin, proof, args)).raw, JSON.stringify(args)).toBe(JSON.stringify({ events: want.events, nextCursor: want.nextCursor }))
      }
    }
  })

  it("a page of another origin sees no event of the app, whatever it carries, and no event of a run whose owner is not known", async () => {
    isolate()
    const { client } = await rig()
    const { raw, page } = await pollAs(client, "http://other.example", undefined)
    expect(raw).not.toContain(MARK)
    expect(raw).not.toContain("plain-prompt")
    expect(raw).not.toContain("gone-prompt")
    // What does not belong to the app stays: a session event, an app that is not isolated, a run of that app.
    expect(types(page)).toEqual(["session:turn-end", "app:event", "workflow:approval-requested"])
    expect(raw).toContain("other-prompt")
  })

  it("the operator and a proven session read everything; the app's own origin reads its events and those of runs with no known owner", async () => {
    isolate()
    const { client } = await rig()
    const all = types((await pollAs(client, undefined, operator)).page)
    expect(all).toHaveLength(events().length)
    expect(types((await pollAs(client, undefined, { kind: "session", sessionId: "s1" })).page)).toEqual(all)
    expect(types((await pollAs(client, own(RULES), undefined)).page)).toEqual(all)
    expect(types((await pollAs(client, own(OTHER), operator)).page)).not.toContain("workflow:gate-report")
  })

  it("no request and no proof (a timer, a boot job) reads nothing of the app", async () => {
    isolate()
    const { client } = await rig()
    const { raw } = await pollAs(client, undefined, undefined)
    expect(raw).not.toContain(MARK)
  })

  it("a setting that could not be read leaves out every event of an app or of an unknown run, for a page", async () => {
    restores.push(installIsolation(isolationInputOf(registry, { setting: readIsolationSetting({ isolated: "nope" }) })), installRunApps(id => runOwner[id]))
    const { client } = await rig()
    const { page } = await pollAs(client, "http://other.example", undefined)
    expect(types(page)).toEqual(["session:turn-end"])
  })

  it("the page is cut after the events are left out: the page is cut after the rule is applied, and the cursor always moves", async () => {
    isolate()
    const hidden = events().filter(e => e.type === "app:event" && e.appId === RULES)
    const shown: SessionEvent[] = [0, 1, 2].map(i => ({ type: "session:turn-end", sessionId: `s${i}`, awaitingInput: false, ts: TS }))
    const { client, ring } = await rig([...hidden, ...hidden, ...hidden, ...shown])
    const total = ring.since(0).nextCursor
    const page = (await pollAs(client, "http://other.example", undefined, { since: 0, limit: 2 })).page
    expect(page.events).toHaveLength(2)
    expect(page.nextCursor).toBe(total)
    // Only hidden events in the window: an empty page, and the cursor still reaches the tail.
    const onlyHidden = await rig([...hidden, ...hidden])
    const empty = (await pollAs(onlyHidden.client, "http://other.example", undefined, { since: 0, limit: 1 })).page
    expect(empty.events).toEqual([])
    expect(empty.nextCursor).toBe(2)
    const operatorPage = (await pollAs(onlyHidden.client, undefined, operator, { since: 0, limit: 1 })).page
    expect(operatorPage.nextCursor).toBe(empty.nextCursor)
  })
})

const SRC = fileURLToPath(new URL("../../../", import.meta.url))
const sources = (): Array<{ file: string; text: string }> =>
  (readdirSync(SRC, { recursive: true }) as string[])
    .filter(f => f.endsWith(".ts") && !f.includes("__tests__") && !f.endsWith(".test.ts"))
    .map(f => ({ file: f, text: readFileSync(join(SRC, f), "utf8") }))

describe("the sweeps: a new reader or a new kind of event breaks one of these", () => {
  const bus = readFileSync(join(SRC, "sessions/event-bus.ts"), "utf8")
  const blocks = bus.split(/\nexport interface /).slice(1).map(b => ({ name: /^(\w+)/.exec(b)![1]!, text: b }))

  it("every `workflow:*` event of the bus is one the test above emits", () => {
    const declared = blocks.flatMap(b => /type: "(workflow:[\w-]+)"/.exec(b.text)?.[1] ?? []).sort()
    expect(declared).toEqual([...new Set(events().map(e => e.type).filter(t => t.startsWith("workflow:")))].sort())
  })

  it("the only event type of the bus that names an app is `app:event`", () => {
    expect(blocks.filter(b => /^\s+appId\??:/m.test(b.text)).map(b => b.name)).toEqual(["AppEvent"])
  })

  it("the ring is read, for content, by `session_events_poll` alone; every other read of it takes a cursor only or replays session events", () => {
    const readers = sources().flatMap(({ file, text }) => (/\b(eventRing|ring)\.since\(/.test(text) ? [`${file}:${text.match(/\b(eventRing|ring)\.since\(/g)!.length}`] : []))
    expect(readers.sort()).toEqual([
      "conversations/conversation-seat-host.ts:1", // the tail cursor only (limit 0)
      "http/routes/events.ts:1", // `/events`: its own ring, fed by the bridge, which relays no workflow or app event
      "orchestration/orchestration-tools.ts:3", // replay of session events (`monitorSessionWait`) and `session_events_poll`, which leaves out what the caller may not reach
      "review/decision-escalation.ts:1", // the tail cursor only
      "review/reviewer-host.ts:3", // the tail cursor only
    ])
  })

  it("every subscriber to the whole bus is one that was read and classified", () => {
    const readers = sources().flatMap(({ file, text }) => (/\.onAny\(/.test(text) ? [file] : []))
    expect(readers.sort()).toEqual([
      "event-ring.ts", // the ring above
      "http/events-ring.ts", // the runtime bus of `/events`, not this one
      "index.ts", // the webhook notifier: turn-end, awaiting-input, exited, cron:unhealthy only
      "orchestration/activities.ts", // projects its own records
      "orchestration/session-follow.ts", // session and task signals only
      "orchestration/workflow-runner.ts", // the engine itself
      "reach/router.ts", // approvals and permissions, by id
      "tool-jobs/delivery-port.ts", // session state only
    ])
  })

  it("the bridge to `/events` relays no event of a workflow or an app", () => {
    expect(readFileSync(join(SRC, "sessions/runtime-event-bridge.ts"), "utf8")).not.toMatch(/"(workflow|app):/)
  })
})
