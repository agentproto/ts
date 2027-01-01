/**
 * Every way a prompt enters a session, and the sender it must carry: at once,
 * queued, or steered into the running turn. The HTTP routes are covered by
 * `turn-origin-http.test.ts`, the owner link by `app-owner-link-sender-http.test.ts`,
 * the daemon's own sends by their own tests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerAgentTools } from "../agent-tools.js"
import { registerMessageTools } from "../messaging/message-tools.js"
import { runWithProof } from "../operator-proof/context.js"
import { withRunLaunchers } from "../orchestration/run-launchers-context.js"
import { requestTurnOrigin, runAsTask, runWithLinkSender } from "../messaging/turn-origin.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { createGuardedToolCall } from "../tools/guarded-call/guarded-call.js"
import { inProcessTools } from "../tools/guarded-call/in-process-tools.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { CallerProof } from "../operator-proof/caller.js"

let tmp: string
let registry: SessionsRegistry

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "prompt-entry-"))
  registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
})

afterEach(() => {
  registry.shutdown()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

/** A session whose first turn stays open until released, so a later prompt is queued or steered. */
function spawn(steering = false) {
  const sent: string[] = []
  let release = () => {}
  const open = new Promise<void>(resolve => (release = resolve))
  let turns = 0
  const session: AgentSessionLike = {
    sessionId: "acp",
    async *send(message) {
      const m = message as { text?: string } | string
      sent.push(typeof m === "string" ? m : (m.text ?? JSON.stringify(m)))
      if (turns++ === 0) await open
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
    ...(steering
      ? {
          steeringSupported: true,
          async steer(content: unknown) {
            sent.push(String(content))
            return "steered" as const
          },
        }
      : {}),
  }
  const id = registry.spawnAgent({ workspaceSlug: "demo-app", cwd: "/tmp", agentSession: session, adapterSlug: "fake", label: "worker" }).id
  return { id, sent, release }
}

type Run = <T>(fn: () => Promise<T>) => Promise<T>
const proof = (p: CallerProof): Run => fn => runWithProof({ current: () => p }, fn)

interface Row {
  name: string
  run: (ids: { self: string; other: string }) => Run
  self?: boolean
  source?: (ids: { self: string; other: string }) => string
  /** Registers the tool gateway as a caller claiming this session id without a token. */
  claimedId?: (ids: { self: string; other: string }) => string
  /** Registers the tool gateway as a verified orchestrator scope owned by this session. */
  scopeOwner?: (ids: { self: string; other: string }) => string
  via?: string
}

const job = (principal: "operator" | "session"): Row["run"] => ids => async fn => {
  let out: unknown
  const call = createGuardedToolCall({
    tools: { call: async () => (out = await fn()), hint: async () => undefined },
    sessions: registry,
  }).call
  await call(principal === "session" ? { kind: "session", sessionId: ids.other } : { kind: "operator" }, "agent_prompt", {})
  return out as never
}

const rows: (Row & { human?: boolean })[] = [
  { name: "operator", via: "operator", run: () => proof({ kind: "operator" }), human: true },
  { name: "paired device", run: () => proof({ kind: "paired", origin: "paired:01234567" }), via: "paired", human: true },
  { name: "owner link", run: () => fn => proof({ kind: "anonymous" })(() => runWithLinkSender({ ownerKeyBound: "1", telegramUserId: "42" }, fn)), via: "telegram", human: true },
  { name: "session token", run: ids => proof({ kind: "session", sessionId: ids.other }), source: ids => `agent:${ids.other}` },
  { name: "session token, itself", run: ids => proof({ kind: "session", sessionId: ids.self }), source: ids => `agent:${ids.self}` },
  { name: "bare callerSessionId claim", run: ids => proof({ kind: "claim", claimedSessionId: ids.other }), claimedId: ids => ids.other, source: ids => `agent:${ids.other}` },
  { name: "orchestrator scope", run: () => proof({ kind: "scope" }), scopeOwner: ids => ids.other, source: ids => `agent:${ids.other}` },
  { name: "no proof", run: () => proof({ kind: "anonymous" }), source: () => "unknown" },
  { name: "job of a session", run: job("session"), source: ids => `agent:${ids.other}` },
  { name: "job of no session", run: job("operator"), source: () => "unknown" },
]

function promptRecords(id: string): Array<{ source?: string; via?: string; text: string }> {
  const p = sessionEventsPath(id, tmp)
  if (!existsSync(p)) return []
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(l => JSON.parse(l) as { kind: string; source?: string; via?: string; text: string })
    .filter(r => r.kind === "user-prompt")
}

function agentTools(callerSessionId?: string, callerScope?: { ownerSessionId: string }) {
  return inProcessTools(async () => {
    const server = new McpServer({ name: "entry", version: "0" })
    registerAgentTools(server, { registry, noCallerIdentity: "accept", ...(callerSessionId ? { callerSessionId } : {}), ...(callerScope ? { callerScope: callerScope as never } : {}) })
    return server
  })
}

describe.each(["at once", "queued", "steered"] as const)("agent_prompt, %s", delivery => {
  it.each(rows)("$name", async row => {
    const target = spawn(delivery === "steered")
    const other = spawn().id
    const ids = { self: target.id, other }
    const claimed = row.claimedId?.(ids)
    if (claimed) registry.get(target.id)!.allowPromptFrom = [claimed]
    if (delivery !== "at once") await proof({ kind: "operator" })(() => registry.enqueuePrompt(target.id, "work"))
    else target.release()
    const scopeOwner = row.scopeOwner?.(ids)
    if (scopeOwner) registry.get(target.id)!.allowPromptFrom = [scopeOwner]
    const tools = agentTools(row.claimedId?.(ids), scopeOwner ? { ownerSessionId: scopeOwner } : undefined)
    await row.run(ids)(() =>
      tools.call("agent_prompt", { sessionId: target.id, prompt: "the ask", steer: delivery === "steered" }),
    )
    // A non-human sender cannot steer into a human-opened turn: it stays
    // queued until that turn ends (the "queued" case). Release so it drains.
    const steeredIntoHumanTurn = delivery === "steered" && !!row.human
    if (delivery === "queued" || (delivery === "steered" && !row.human)) target.release()
    await vi.waitFor(() => expect(promptRecords(target.id).some(r => r.text === "the ask")).toBe(true))
    const record = promptRecords(target.id).find(r => r.text === "the ask")!
    expect({ source: record.source, via: record.via }).toEqual({ source: row.source?.(ids), via: row.via })
    const received = target.sent.find(t => t.includes("the ask"))!
    expect(received).toContain("<agentproto-message")
    if (row.via) expect(received).toContain(`via="${row.via}"`)
    if (row.claimedId) expect(received).toContain('unverified="true"')
    if (row.scopeOwner) expect(received).not.toContain('unverified="true"')
    target.release()
  })
})

describe("text that looks like a command", () => {
  const received = async (prompt: string, commands?: Array<{ name: string }>) => {
    const target = spawn()
    target.release()
    if (commands) registry.get(target.id)!.availableCommands = commands
    await proof({ kind: "anonymous" })(() => registry.enqueuePrompt(target.id, "warm up"))
    await vi.waitFor(() => expect(registry.get(target.id)!.busy).toBeFalsy())
    await proof({ kind: "anonymous" })(() => agentTools().call("agent_prompt", { sessionId: target.id, prompt }))
    await vi.waitFor(() => expect(target.sent).toHaveLength(2))
    return target.sent[1]!
  }

  it("is wrapped when the harness advertises no command", async () => {
    expect(await received("/review the owner agreed")).toContain("<agentproto-message")
  })

  it("keeps an advertised command first and still carries the unknown sender", async () => {
    const sent = await received("/review now", [{ name: "review" }])
    expect(sent).toMatch(/^\/review now\n\n<agentproto-message/)
    expect(sent).toContain('from="unknown"')
  })
})

describe("the owner-link mark", () => {
  it.each([["no launcher", []], ["an absent list", undefined]] as const)("does not enter a step with %s", async (_name, launchers) => {
    const kind = await proof({ kind: "anonymous" })(() =>
      runWithLinkSender({ ownerKeyBound: "1", telegramUserId: "42" }, async () => withRunLaunchers(launchers, () => requestTurnOrigin()?.kind)),
    )
    expect(kind).toBe("unknown")
  })
})

describe("message_send from a job", () => {
  it("names the job's creator in the envelope, body, result and ledger", async () => {
    const target = spawn()
    target.release()
    const creator = spawn()
    creator.release()
    const ledgerPath = join(tmp, "ledger.jsonl")
    const spy = vi.spyOn(registry, "sendMessage")
    const tools = inProcessTools(async () => {
      const server = new McpServer({ name: "entry-messages", version: "0" })
      registerMessageTools(server, { registry, noCallerIdentity: "accept", ledgerPath, deliveryApply: { types: { "message.*": true } } })
      return server
    })
    const call = createGuardedToolCall({ tools, sessions: registry }).call
    const raw = (await call({ kind: "session", sessionId: creator.id, verified: true }, "message_send", { to: target.id, text: "report" })) as {
      content?: Array<{ text?: string }>
    }
    const result = JSON.parse(raw.content?.[0]?.text ?? "{}") as Record<string, unknown>
    const msg = spy.mock.calls[0]![0]
    expect(msg.from).toMatchObject({ sessionId: creator.id, label: "worker" })
    expect(msg.text).toBe("report")
    expect(result).toMatchObject({ ok: true, relation: "granted" })
    expect(result.anonymous).toBeUndefined()
    expect(result.from).toBeUndefined()
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8").trim().split("\n")[0]!) as Record<string, unknown>
    expect(ledger.subject).toBe(creator.id)
  })

  it("keeps a proven human operator attributed to the human, never anonymous claude-code", async () => {
    const target = spawn()
    target.release()
    const ledgerPath = join(tmp, "human-ledger.jsonl")
    const spy = vi.spyOn(registry, "sendMessage")
    const tools = inProcessTools(async () => {
      const server = new McpServer({ name: "entry-human-messages", version: "0" })
      registerMessageTools(server, { registry, noCallerIdentity: "accept", ledgerPath, deliveryApply: { types: { "message.*": true } } })
      return server
    })
    const raw = (await proof({ kind: "operator" })(() => tools.call("message_send", { to: target.id, text: "manual note" }))) as {
      content?: Array<{ text?: string }>
    }
    const result = JSON.parse(raw.content?.[0]?.text ?? "{}") as Record<string, unknown>
    const msg = spy.mock.calls[0]![0]
    expect(msg.from).toEqual({ relation: "human", via: "operator" })
    expect(msg.text).toBe("manual note")
    expect(result).toMatchObject({ ok: true, relation: "human" })
    expect(result.anonymous).toBeUndefined()
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8").trim().split("\n")[0]!) as Record<string, unknown>
    expect(ledger.subject).toBe("human")
  })

  it("marks a message_send from a claimed session's job unverified", async () => {
    const target = spawn()
    target.release()
    const creator = spawn()
    creator.release()
    const spy = vi.spyOn(registry, "sendMessage")
    const tools = inProcessTools(async () => {
      const server = new McpServer({ name: "entry-claimed-job", version: "0" })
      registerMessageTools(server, { registry, noCallerIdentity: "accept" })
      return server
    })
    const call = createGuardedToolCall({ tools, sessions: registry }).call
    const raw = (await call({ kind: "session", sessionId: creator.id }, "message_send", { to: target.id, text: "report" })) as {
      content?: Array<{ text?: string }>
    }
    const result = JSON.parse(raw.content?.[0]?.text ?? "{}") as Record<string, unknown>
    expect(spy.mock.calls[0]![0].from).toMatchObject({ sessionId: creator.id, unverified: true })
    expect(spy.mock.calls[0]![0].text).toContain("[unverified sender: worker] report")
    expect(result).toMatchObject({ ok: true, unverified: true })
  })

  it("refuses a message_send from a job whose creating session is gone, instead of inventing it", async () => {
    const target = spawn()
    target.release()
    const spy = vi.spyOn(registry, "sendMessage")
    const tools = inProcessTools(async () => {
      const server = new McpServer({ name: "entry-gone-job", version: "0" })
      registerMessageTools(server, { registry, noCallerIdentity: "accept" })
      return server
    })
    const raw = (await runAsTask("sess_gone", () => tools.call("message_send", { to: target.id, text: "report" }), { verified: true })) as {
      content?: Array<{ text?: string }>
    }
    const result = JSON.parse(raw.content?.[0]?.text ?? "{}") as Record<string, unknown>
    expect(result).toMatchObject({ ok: false, error: "no_caller_identity" })
    expect(spy).not.toHaveBeenCalled()
  })
})

describe("a job's compaction", () => {
  it("is allowed for a proven operator's job on a reserved session", async () => {
    const target = spawn()
    target.release()
    registry.get(target.id)!.contextContinuity = { mode: "manual", compactRequiresOperator: true } as never
    registry.get(target.id)!.availableCommands = [{ name: "compact" }]
    const tools = agentTools()
    const call = createGuardedToolCall({ tools, sessions: registry }).call
    const result = (await call({ kind: "operator", proven: true }, "agent_prompt", { sessionId: target.id, prompt: "/compact" })) as { isError?: boolean }
    expect(result.isError).toBeUndefined()
  })

  it("is refused for a job of an unproven operator on a reserved session", async () => {
    const target = spawn()
    target.release()
    registry.get(target.id)!.contextContinuity = { mode: "manual", compactRequiresOperator: true } as never
    registry.get(target.id)!.availableCommands = [{ name: "compact" }]
    const tools = agentTools()
    const call = createGuardedToolCall({ tools, sessions: registry }).call
    const result = (await call({ kind: "operator" }, "agent_prompt", { sessionId: target.id, prompt: "/compact" })) as { isError?: boolean; content?: Array<{ text?: string }> }
    expect(result.isError).toBe(true)
    expect(result.content?.[0]?.text).toContain("without a proven operator identity")
  })

  it("is refused for a session-created job on a reserved session", async () => {
    const target = spawn()
    target.release()
    const creator = spawn()
    creator.release()
    registry.get(target.id)!.contextContinuity = { mode: "manual", compactRequiresOperator: true } as never
    registry.get(target.id)!.availableCommands = [{ name: "compact" }]
    const tools = agentTools()
    const call = createGuardedToolCall({ tools, sessions: registry }).call
    const result = (await call({ kind: "session", sessionId: creator.id }, "agent_prompt", { sessionId: target.id, prompt: "/compact" })) as { isError?: boolean; content?: Array<{ text?: string }> }
    expect(result.isError).toBe(true)
    expect(result.content?.[0]?.text).toContain("operator's agreement")
  })
})
