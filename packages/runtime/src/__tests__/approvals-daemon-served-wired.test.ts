/**
 * The way the daemon wires it: `installDaemonCallGate` with the real sessions registry reads the mount of each session from its
 * descriptor, as a launch, a restart and a resume write it. No test here installs the mount reader by hand: a wiring that is not
 * made in `installDaemonCallGate` makes every one of them red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { z } from "zod"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { installDaemonCallGate } from "../approvals/call-gate/daemon.js"
import { installCallGate, installedCallGate } from "../approvals/call-gate/installed.js"
import { installDaemonMounts, installedDaemonMounts } from "../approvals/call-gate/daemon-served.js"
import { installHarnessRequests, installedHarnessRequests } from "../approvals/harness-requests/installed.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL, UI_CARD_CHANNEL } from "../approvals/registry.js"
import { createHumanProof } from "../approvals/rules/human-proof.js"
import { sealRules } from "../approvals/rules/seal.js"
import { whenRulesRead, markRuledPermission, forgetRuledPermission, rulesWaitersOf } from "../approvals/call-gate/ruled-permissions.js"
import { spawnAgentSession } from "../spawn/session-spawn.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { withToolDenyGate } from "../tools/tool-deny-gate.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const DAEMON = "http://127.0.0.1:18790/mcp"
const RULES = { defaults: { rules: { "agentproto/config_set": "deny" } } }
const ONCE = [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "once", name: "Once", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }]

let tmp: string
let home: string
let configPath: string
let bus: SessionEventBus
let registry: SessionsRegistry
let engine: ApprovalsEngine
const outcomes: string[] = []

/** A scripted harness session that surfaces one permission prompt for `tool` when it is sent a prompt, and records the option it was answered with. */
const heldAgent = (tool: string): AgentSessionLike => {
  let release: (() => void) | undefined
  return {
    sessionId: `acp-${Math.random().toString(36).slice(2)}`,
    async *send() {
      yield { kind: "agent-prompt", toolCallId: `tc-${tool}`, toolName: tool, resolvedToolName: tool, text: `Allow "${tool}"?`, options: ONCE, rawInput: { key: "k" } }
      await new Promise<void>(r => { release = r })
      yield { kind: "turn-end", reason: "completed" }
    },
    respondPermission(_id, resolution) {
      outcomes.push("optionId" in resolution ? resolution.optionId : "cancelled")
      release?.()
      return true
    },
    async cancel() {},
    async close() { release?.() },
  }
}
const resolverFor = (tool: string): AgentAdapterResolver => async () => ({ async startSession() { return heldAgent(tool) }, commandPreview: "mock-adapter" })
const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) { if (cond()) return; await new Promise(r => setTimeout(r, 5)) }
  throw new Error(`never became true: ${what}`)
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "daemon-served-wired-"))
  home = join(tmp, "approvals")
  mkdirSync(home, { recursive: true })
  configPath = join(tmp, "config.json")
  writeFileSync(configPath, JSON.stringify({ approvals: { rules: RULES } }))
  await sealRules(home, RULES as never, createHumanProof({ channel: WEB_CLICK_CHANNEL, actor: "owner", decidedAt: new Date().toISOString() }))
  bus = createSessionEventBus()
  registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [WEB_CLICK_CHANNEL, UI_CARD_CHANNEL], owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, a) => a === "owner" } })
  outcomes.length = 0
  installDaemonMounts(undefined)
})
afterEach(() => {
  installCallGate(undefined)
  installHarnessRequests(undefined)
  installDaemonMounts(undefined)
  registry.shutdown()
  engine.dispose()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const wire = (daemonMcpUrl: string | null = DAEMON) =>
  installDaemonCallGate({ registry, events: bus, engine, ...(daemonMcpUrl !== null ? { daemonMcpUrl } : {}), findApprovalForCall: q => engine.findApprovalForCall(q), stateDir: home, configPath, log: () => {} })

/** The call the harness makes next, through the daemon's own door, in the same session. */
async function callThroughDaemonDoor(sessionId: string): Promise<{ isError?: boolean; body: Record<string, unknown>; ran: number }> {
  const raw = new McpServer({ name: "t", version: "1" })
  const ran = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }))
  withToolDenyGate(raw, [], sessionId).tool("config_set", "x", { key: z.string().optional() }, ran)
  const client = new Client({ name: "c", version: "1" })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([raw.connect(a), client.connect(b)])
  const out = await client.callTool({ name: "config_set", arguments: { key: "k" } })
  return { ...(out.isError ? { isError: true } : {}), body: JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>, ran: ran.mock.calls.length }
}

describe("a session whose mount the daemon wrote: the harness question is answered, the daemon's door decides", () => {
  const launch = async (): Promise<string> => {
    const r = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolverFor("mcp__agentproto__config_set"), daemonMcpUrl: DAEMON, resolveAgentsMd: async () => ({ mode: "absent", contractLine: "x" }), resolveWorkspaceRules: async () => ({}) } as never,
      { adapter: "claude-code", cwd: tmp, permissionHold: true } as never,
    )
    if (!r.ok) throw new Error(`launch failed: ${JSON.stringify(r)}`)
    return r.descriptor.id
  }

  it("a launch: the descriptor the launch wrote carries the address and the session, and the prompt is answered once", async () => {
    wire()
    const id = await launch()
    const mount = registry.get(id)?.mcpServers?.find(m => m.name === "agentproto")
    expect(mount?.ref).toContain(DAEMON)
    expect(mount?.ref).toContain(id)
    expect(registry.get(id)?.harness).toBeDefined()
    void registry.sendPrompt(id, "go").catch(() => {})
    await until(() => outcomes.length > 0, "the harness answered")
    expect(outcomes).toEqual(["once"])
    const out = await callThroughDaemonDoor(id)
    expect(out).toMatchObject({ isError: true, body: { error: "rule_denied", target: "agentproto/config_set" }, ran: 0 })
  })

  it("a restart: the fresh session's descriptor is stamped with its own id and is recognised", async () => {
    wire()
    const first = await launch()
    const prev = registry.get(first)!
    const restarted = await restartAgentSession(registry, resolverFor("mcp__agentproto__config_set"), prev, { forceAgentResume: true, daemonMcpUrl: DAEMON, loadDefaultsConfig: async () => undefined })
    expect(restarted.desc.id).not.toBe(first)
    expect(restarted.desc.mcpServers?.find(m => m.name === "agentproto")?.ref).toContain(restarted.desc.id)
    outcomes.length = 0
    void registry.sendPrompt(restarted.desc.id, "go").catch(() => {})
    await until(() => outcomes.length > 0, "the restarted session was answered")
    expect(outcomes).toEqual(["once"])
    expect(await callThroughDaemonDoor(restarted.desc.id)).toMatchObject({ isError: true, ran: 0 })
  })

  it("a resume: the persisted descriptor (same id, no session token) is recognised", async () => {
    wire()
    const first = await launch()
    // What a resume reads back: the mounts as they were persisted, under the id the row keeps.
    const persisted = JSON.parse(JSON.stringify(registry.get(first)!.mcpServers).split(first).join("sess_resumed")) as never
    const resumed = registry.spawnAgent({ id: "sess_resumed", workspaceSlug: "default", cwd: tmp, agentSession: heldAgent("mcp__agentproto__config_set"), adapterSlug: "claude-code", permissionHold: true, mcpServers: persisted })
    outcomes.length = 0
    void registry.sendPrompt(resumed.id, "go").catch(() => {})
    await until(() => outcomes.length > 0, "the resumed session was answered")
    expect(outcomes).toEqual(["once"])
    expect(await callThroughDaemonDoor(resumed.id)).toMatchObject({ isError: true, ran: 0 })
  })

  it("a mount that names another session is not this session's: the harness keeps its question", async () => {
    wire()
    const first = await launch()
    const foreign = JSON.parse(JSON.stringify(registry.get(first)!.mcpServers)) as never
    const other = registry.spawnAgent({ id: "sess_other", workspaceSlug: "default", cwd: tmp, agentSession: heldAgent("mcp__agentproto__config_set"), adapterSlug: "claude-code", permissionHold: true, mcpServers: foreign })
    outcomes.length = 0
    void registry.sendPrompt(other.id, "go").catch(() => {})
    await new Promise(r => setTimeout(r, 150))
    expect(outcomes).toEqual([])
  })

  it("without the daemon's address nothing is recognised: the harness keeps its own question (the behaviour before)", async () => {
    wire(null)
    expect(installedDaemonMounts()).toBeUndefined()
    const id = await launch()
    void registry.sendPrompt(id, "go").catch(() => {})
    await new Promise(r => setTimeout(r, 100))
    expect(outcomes).toEqual([])
  })
})

describe("what installDaemonCallGate itself installs", () => {
  it("the call gate, the mount reader, the harness requests and the answer that closes them", async () => {
    expect(installedCallGate()).toBeUndefined()
    wire()
    expect(installedCallGate()).toBeDefined()
    expect(installedDaemonMounts()).toBeDefined()
    expect(installedHarnessRequests()).toBeDefined()
    // A permission settled by any route leaves the table the rules are read in, and what waits on it is woken.
    markRuledPermission("p-wired", { state: "checking" })
    let woke = false
    void whenRulesRead("p-wired").then(() => { woke = true })
    expect(rulesWaitersOf("p-wired")).toBe(1)
    const requests = installedHarnessRequests()!
    const resolved = vi.spyOn(requests, "resolved")
    bus.emit({ type: "session:permission-resolved", sessionId: "s", permissionId: "p-wired", decision: "approve" } as never)
    await until(() => woke, "the wait ended")
    expect(resolved).toHaveBeenCalledWith("p-wired", "answered")
    expect(rulesWaitersOf("p-wired")).toBe(0)
    forgetRuledPermission("p-wired")
  })
})
