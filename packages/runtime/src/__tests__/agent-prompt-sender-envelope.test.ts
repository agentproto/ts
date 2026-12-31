/**
 * `agent_prompt` from another session: daemon-attested sender envelope +
 * inbox digest placement.
 *
 * Regression: a session-driven prompt reached the target as raw text with no
 * sender, while a waiting `fyi` inbox notice was glued ABOVE it in the same
 * block — the target read the notice's sender (e.g. a `granted` peer) as the
 * author of the prompt and refused to act. Now the prompt is wrapped in the
 * same `<agentproto-message>` envelope `message_send` uses (sender id, label,
 * relation, and the operator's `via`), a real slash command leads with the
 * command itself and the inbox notice is clearly separated AFTER the prompt.
 * Covers idle delivery, queued replay and steer.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerAgentTools } from "../agent-tools.js"
import { runWithProof } from "../operator-proof/context.js"
import {
  createSessionsRegistry,
  type AgentSessionLike,
  type SessionsRegistry,
} from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"

type SteerOutcome = "steered" | "promptRequired" | "unsupported"

function fakeAgent(opts?: { steer?: (content: unknown) => Promise<SteerOutcome> }) {
  const sent: string[] = []
  const steered: string[] = []
  const gates: Array<() => void> = []
  const session: AgentSessionLike = {
    sessionId: "acp",
    pid: 1,
    async *send(message) {
      const m = message as { text?: string } | string
      sent.push(typeof m === "string" ? m : (m.text ?? ""))
      await new Promise<void>(resolve => gates.push(resolve))
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {
      gates.shift()?.()
    },
    async close() {},
    ...(opts?.steer
      ? {
          steeringSupported: true,
          async steer(content: unknown) {
            const m = content as { text?: string } | string
            steered.push(typeof m === "string" ? m : (m.text ?? ""))
            return opts.steer!(content)
          },
        }
      : {}),
  }
  return { session, sent, steered, finishTurn: () => gates.shift()?.() }
}

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("condition not met in time")
    await new Promise(r => setTimeout(r, 10))
  }
}

async function toolsAs(registry: SessionsRegistry, callerSessionId?: string) {
  const server = new McpServer({ name: "sender-envelope-test", version: "0.0.0" })
  registerAgentTools(server, {
    registry,
    ...(callerSessionId ? { callerSessionId } : {}),
  })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await server.connect(st)
  const client = new Client({ name: "sender-envelope-client", version: "0.0.0" })
  await client.connect(ct)
  return {
    call: async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
      // The caller's request carries its own proof: a session token for a
      // session caller, the operator credential for the operator.
      const proof = callerSessionId
        ? { current: () => ({ kind: "session" as const, sessionId: callerSessionId }) }
        : { current: () => ({ kind: "operator" as const }) }
      const r = (await runWithProof(proof, () => client.callTool({ name, arguments: args }))) as {
        content: Array<{ text: string }>
        isError?: boolean
      }
      const text = r.content[0]!.text
      let body: Record<string, unknown>
      try {
        body = JSON.parse(text) as Record<string, unknown>
      } catch {
        body = { raw: text }
      }
      return { ...body, isError: r.isError === true }
    },
    close: () => client.close(),
  }
}

function records(tmp: string, id: string, kind: string): Array<Record<string, unknown>> {
  const p = sessionEventsPath(id, tmp)
  if (!existsSync(p)) return []
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(l => JSON.parse(l) as Record<string, unknown>)
    .filter(r => r.kind === kind)
}

describe("agent_prompt from another session: attested sender + inbox digest order", () => {
  let tmp: string
  let registry: SessionsRegistry
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "agent-prompt-sender-"))
    registry = createSessionsRegistry({
      persist: false,
      transcriptDir: tmp,
      sessionEvents: createSessionEventBus(),
    })
  })
  afterEach(async () => {
    registry.shutdown()
    await registry.settlePendingWrites?.()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const spawn = (label: string, extra: { parentSessionId?: string; agent?: ReturnType<typeof fakeAgent>; allowPromptFrom?: string[] } = {}) => {
    const a = extra.agent ?? fakeAgent()
    const desc = registry.spawnAgent({
      workspaceSlug: "w",
      cwd: "/tmp",
      agentSession: a.session,
      adapterSlug: "mock",
      label,
      ...(extra.parentSessionId ? { parentSessionId: extra.parentSessionId, depth: 1 } : {}),
      ...(extra.allowPromptFrom ? { allowPromptFrom: extra.allowPromptFrom } : {}),
    })
    return { desc, a }
  }

  it("wraps a session prompt with its sender and puts the inbox notice AFTER it, separately", async () => {
    const parent = spawn("boss")
    const child = spawn("worker", { parentSessionId: parent.desc.id })
    const peer = spawn("peer")
    const asPeer = await toolsAs(registry, peer.desc.id)
    const sentFyi = await asPeer.call("message_send", {
      to: child.desc.id,
      text: "peer progress note",
      urgency: "fyi",
    })
    expect(sentFyi).toMatchObject({ ok: true, relation: "granted" })

    const asParent = await toolsAs(registry, parent.desc.id)
    const res = await asParent.call("agent_prompt", {
      sessionId: child.desc.id,
      prompt: "fix the failing build",
    })
    expect(res.isError).toBe(false)
    await until(() => child.a.sent.length === 1)
    const text = child.a.sent[0]!

    // The prompt itself travels inside the message_send envelope, with the
    // daemon-attested sender id + label + relation.
    expect(text).toMatch(
      new RegExp(
        `^<agentproto-message id="msg_[a-z0-9]+" from="parent" session="${parent.desc.id}" label="boss" kind="notice">\\n<body>\\nfix the failing build\\n</body>\\n</agentproto-message>`,
      ),
    )
    // The unread fyi notice is clearly separated and AFTER the prompt.
    expect(text).toContain(`</agentproto-message>\n\n<agentproto-inbox unread="1">`)
    expect(text.indexOf("fix the failing build")).toBeLessThan(text.indexOf("<agentproto-inbox"))
    expect(text.startsWith("<agentproto-inbox")).toBe(false)
    expect(text).toContain(`${sentFyi.messageId} from granted ${peer.desc.id} (peer) [report]`)

    // The transcript still records the caller's own ask (not the envelope),
    // and the digest as its own system slice.
    await until(() => records(tmp, child.desc.id, "user-prompt").length === 1)
    expect(records(tmp, child.desc.id, "user-prompt")).toEqual([
      expect.objectContaining({ text: "fix the failing build", source: `agent:${parent.desc.id}` }),
    ])
    expect(records(tmp, child.desc.id, "system-prompt")[0]!.text).toContain("<agentproto-inbox")

    child.a.finishTurn()
    await asParent.close()
    await asPeer.close()
  })

  it("a granted same-workspace session's prompt names that relation too", async () => {
    const target = spawn("worker")
    const driver = spawn("peer")
    registry.setPromptPolicy(target.desc.id, [driver.desc.id])
    const asDriver = await toolsAs(registry, driver.desc.id)
    const res = await asDriver.call("agent_prompt", {
      sessionId: target.desc.id,
      prompt: "please report status",
    })
    expect(res.isError).toBe(false)
    await until(() => target.a.sent.length === 1)
    expect(target.a.sent[0]).toContain(
      `from="granted" session="${driver.desc.id}" label="peer"`,
    )
    target.a.finishTurn()
    await asDriver.close()
  })

  it("shows the operator's proof on the prompt — the via dot", async () => {
    const target = spawn("worker")
    const operator = await toolsAs(registry)
    const res = await operator.call("agent_prompt", {
      sessionId: target.desc.id,
      prompt: "operator typed this",
    })
    expect(res.isError).toBe(false)
    await until(() => target.a.sent.length === 1)
    expect(target.a.sent[0]).toContain("<agentproto-message")
    expect(target.a.sent[0]).toContain('from="human" via="operator"')
    expect(target.a.sent[0]).toContain("operator typed this")
    target.a.finishTurn()
    await operator.close()
  })

  it("leaves a slash command verbatim and keeps the inbox notice out of its text", async () => {
    const parent = spawn("boss")
    const child = spawn("worker", { parentSessionId: parent.desc.id })
    const peer = spawn("peer")
    const asPeer = await toolsAs(registry, peer.desc.id)
    await asPeer.call("message_send", {
      to: child.desc.id,
      text: "peer fyi",
      urgency: "fyi",
    })
    const asParent = await toolsAs(registry, parent.desc.id)
    registry.get(child.desc.id)!.availableCommands = [{ name: "model" }]
    const res = await asParent.call("agent_prompt", {
      sessionId: child.desc.id,
      prompt: "/model fast",
    })
    expect(res.isError).toBe(false)
    await until(() => child.a.sent.length === 1)
    // The command leads (adapters dispatch on the leading `/`); the session's
    // attested sender follows it.
    expect(child.a.sent[0]!.startsWith("/model fast")).toBe(true)
    expect(child.a.sent[0]).toContain("<agentproto-message")
    expect(child.a.sent[0]).toContain(`session="${parent.desc.id}"`)
    // The digest still rides as a system slice.
    await until(() => records(tmp, child.desc.id, "system-prompt").length === 1)
    expect(records(tmp, child.desc.id, "system-prompt")[0]!.text).toContain("<agentproto-inbox")
    child.a.finishTurn()
    await asParent.close()
    await asPeer.close()
  })

  it("queued replay: a prompt parked behind a running turn keeps its envelope and the notice after it", async () => {
    const parent = spawn("boss")
    const child = spawn("worker", { parentSessionId: parent.desc.id })
    const peer = spawn("peer")
    const firstTurn = await registry.enqueuePrompt(child.desc.id, "current work", {})
    expect(firstTurn).toMatchObject({ delivery: "delivered" })
    await until(() => child.a.sent.length === 1)

    const asParent = await toolsAs(registry, parent.desc.id)
    const queued = await asParent.call("agent_prompt", {
      sessionId: child.desc.id,
      prompt: "queued follow-up",
    })
    expect(queued).toMatchObject({ ok: true, queued: true, delivery: "queued-mid-turn" })
    expect(registry.get(child.desc.id)?.promptQueue).toHaveLength(1)

    const asPeer = await toolsAs(registry, peer.desc.id)
    const fyi = await asPeer.call("message_send", {
      to: child.desc.id,
      text: "peer fyi while busy",
      urgency: "fyi",
    })
    expect(fyi).toMatchObject({ ok: true, relation: "granted" })

    child.a.finishTurn()
    await until(() => child.a.sent.length === 2)
    const replayed = child.a.sent[1]!
    expect(replayed).toContain(
      `<agentproto-message id="msg_`,
    )
    expect(replayed).toContain(
      `from="parent" session="${parent.desc.id}" label="boss"`,
    )
    expect(replayed).toContain("<body>\nqueued follow-up\n</body>")
    expect(replayed).toContain(`</agentproto-message>\n\n<agentproto-inbox unread="1">`)
    expect(replayed.indexOf("queued follow-up")).toBeLessThan(replayed.indexOf("<agentproto-inbox"))
    expect(replayed).toContain(`${fyi.messageId} from granted ${peer.desc.id} (peer) [report]`)
    child.a.finishTurn()
    await asParent.close()
    await asPeer.close()
  })

  it("steer: a prompt injected into the running turn carries the sender envelope too", async () => {
    const parent = spawn("boss")
    const child = spawn("worker", {
      parentSessionId: parent.desc.id,
      agent: fakeAgent({ steer: async () => "steered" }),
    })
    await registry.enqueuePrompt(child.desc.id, "long work", {})
    await until(() => child.a.sent.length === 1)

    const asParent = await toolsAs(registry, parent.desc.id)
    const res = await asParent.call("agent_prompt", {
      sessionId: child.desc.id,
      prompt: "change direction now",
    })
    expect(res).toMatchObject({ ok: true, delivery: "steered", pending: false })
    expect(child.a.sent).toEqual(["long work"])
    expect(child.a.steered).toHaveLength(1)
    const steered = child.a.steered[0]!
    expect(steered).toMatch(
      new RegExp(
        `^<agentproto-message id="msg_[a-z0-9]+" from="parent" session="${parent.desc.id}" label="boss" kind="notice">\\n<body>\\nchange direction now\\n</body>\\n</agentproto-message>`,
      ),
    )
    child.a.finishTurn()
    await asParent.close()
  })
})
