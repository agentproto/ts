/**
 * A person who writes to a session through the interfaces (the HTTP prompt route, which the CLI and the panels call) resets the
 * count of reminders, in both arms of the route; a prompt of another session does not.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"
import { startHttpServer } from "../../../http/http-server.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike } from "../../../sessions/sessions.js"
import { createRuntimeEvents } from "../../../events.js"
import { createRefusalReminder, watchForReminders } from "../index.js"
import { HUMAN_PROMPT_SOURCES } from "../installed.js"
import { PERSON_INBOUND_PROVIDERS } from "../../../messaging/inbound-adapters.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../../../operator-proof/client.js"

const idle = (): AgentSessionLike => ({ sessionId: "x", async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }) as never
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const srv = createServer()
  srv.once("error", reject)
  srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
})

/** A daemon home of its own, holding the operator credential the proofs are signed with. */
function useTempHome(): void {
  let home = ""
  let previousHome: string | undefined
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "reminder-home-"))
    previousHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    ensureOperatorCredentialFile()
  })
  afterEach(() => {
    if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })
}

describe("the HTTP prompt route resets the reminders in a row", () => {
  useTempHome()

  it.each([["wait=false (queued arm)", "?wait=false"], ["blocking arm", ""]] as const)("%s", async (_label, query) => {
    const bus = createSessionEventBus()
    const registry = createSessionsRegistry({ persist: false, sessionEvents: bus })
    const child = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: idle(), adapterSlug: "fake" })
    const sent: string[] = []
    const reminder = createRefusalReminder({
      registry: { get: (id: string) => registry.get(id), sendMessage: async (m: { text: string; id: string }) => (sent.push(m.text), { messageId: m.id, delivered: null, queued: false, urgencyApplied: "next-turn" }), listQueuedPrompts: () => [], promoteQueuedPrompt: () => ({ promoted: false, position: -1 }) } as never,
      log: () => {},
    })
    watchForReminders(bus, reminder)
    const round = async (): Promise<void> => {
      bus.emit({ type: "session:turn-start", sessionId: child.id, ts: new Date().toISOString() })
      reminder.note({ sessionId: child.id, harness: "opencode", toolCallId: `c${Math.random()}`, tool: "shell", reason: "refused", cause: "refused-by-rule" } as never)
      bus.emit({ type: "session:turn-end", sessionId: child.id, awaitingInput: false, ts: new Date().toISOString(), reason: "cancelled" })
      await new Promise(r => setTimeout(r, 5))
    }
    await round(); await round(); await round()
    expect(sent).toHaveLength(2)
    const port = await freePort()
    const http = await startHttpServer({
      port, auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(), heartbeat: { start() {}, stop() {}, async fireNow() {} },
      sessions: registry, meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const url = `http://127.0.0.1:${port}/sessions/${child.id}/prompt${query}`
      const body = JSON.stringify({ prompt: "carry on" })
      const post = async (proof: Record<string, string>): Promise<void> => {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...proof }, body })
        expect(res.ok).toBe(true)
        await new Promise(r => setTimeout(r, 30))
        await round()
      }
      // A call that proves no identity is not a person.
      await post({})
      expect(sent).toHaveLength(2)
      await post(operatorCredentialHeaders({ url, method: "POST", body, env: {} }))
      expect(sent).toHaveLength(3)
    } finally { await http.stop(); registry.shutdown() }
  })
})

describe("the chat route and every source the daemon knows", () => {
  useTempHome()
  const setup = () => {
    const bus = createSessionEventBus()
    const registry = createSessionsRegistry({ persist: false, sessionEvents: bus })
    const child = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: idle(), adapterSlug: "fake" })
    const sent: string[] = []
    const reminder = createRefusalReminder({
      registry: { get: (id: string) => registry.get(id), sendMessage: async (m: { text: string; id: string }) => (sent.push(m.text), { messageId: m.id, delivered: null, queued: false, urgencyApplied: "next-turn" }), listQueuedPrompts: () => [], promoteQueuedPrompt: async () => ({}) } as never,
      log: () => {},
    })
    watchForReminders(bus, reminder)
    const round = async (promptSource?: string): Promise<void> => {
      bus.emit({ type: "session:turn-start", sessionId: child.id, ts: new Date().toISOString(), ...(promptSource ? { promptSource } : {}) })
      reminder.note({ sessionId: child.id, harness: "opencode", toolCallId: `c${Math.random()}`, tool: "shell", reason: "refused", cause: "refused-by-rule" } as never)
      bus.emit({ type: "session:turn-end", sessionId: child.id, awaitingInput: false, ts: new Date().toISOString(), reason: "cancelled" })
      await new Promise(r => setTimeout(r, 5))
    }
    return { bus, registry, child, sent, round }
  }

  it("a person writing through POST /sessions/:id/chat (source http:chat) starts the count again", async () => {
    const { registry, child, sent, round } = setup()
    await round(); await round(); await round()
    expect(sent).toHaveLength(2)
    const port = await freePort()
    const http = await startHttpServer({
      port, auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(), heartbeat: { start() {}, stop() {}, async fireNow() {} },
      sessions: registry, meta: { workspace: process.cwd(), registered: [] },
    })
    const abort = new AbortController()
    try {
      const url = `http://127.0.0.1:${port}/sessions/${child.id}/chat`
      const body = JSON.stringify({ prompt: "carry on" })
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...operatorCredentialHeaders({ url, method: "POST", body, env: {} }) }, body, signal: abort.signal })
      expect(res.ok).toBe(true)
      await new Promise(r => setTimeout(r, 30))
      abort.abort()
      await round()
      expect(sent).toHaveLength(3)
    } finally { abort.abort(); await http.stop(); registry.shutdown() }
  })

  it.each([
    ["http:chat", true], ["user", true], ["telegram", true], ["whatsapp", true], ["slack", true],
    // A source nobody listed is not a person: only the known human sources start the count again.
    ["zz-invented-source", false], ["an unknown surface", false], ["sandbox:sb_1", false], ["agent-role-refresh", false], ["ingress-alert", false],
    ["approval-refusal", false], ["background-task", false], ["autonomous", false], ["runtime:auto-compact", false], ["runtime:context-rescue", false],
    ["daemon:turn-retry", false], ["cron", false], ["session-follow", false], ["workflow:agent-step", false], ["tool-job:tj_1", false], ["child:legacy", false],
  ] as const)("a turn whose source is %s %s the count", async (source, resets) => {
    const { registry, sent, round } = setup()
    try {
      await round(); await round(); await round()
      expect(sent).toHaveLength(2)
      await round(source)
      // After a reset the next refusal is reminded again; without one the cap of two holds.
      expect(sent).toHaveLength(resets ? 3 : 2)
    } finally { registry.shutdown() }
  })

  it("the human sources are `user`, the chat route's, and the providers classified as a person where the providers are listed", () => {
    expect([...HUMAN_PROMPT_SOURCES].sort()).toEqual(["http:chat", "user", ...PERSON_INBOUND_PROVIDERS].sort())
  })

  it("a channel added by configuration alone reaches the session with no prompt source: its turn is `unattributed`, and starts the count again", async () => {
    const { sent, round, bus, child } = setup()
    await round(); await round(); await round()
    expect(sent).toHaveLength(2)
    // what the session registry emits for a prompt routed from an inbound endpoint (the router passes no source)
    bus.emit({ type: "session:turn-start", sessionId: child.id, ts: new Date().toISOString(), unattributed: true })
    await round()
    expect(sent).toHaveLength(3)
  })
})
