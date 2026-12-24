/**
 * A session started under native lines holds the questions its lines raise, and the daemon judges them with the real gate:
 * real sessions registry, real approvals engine and call gate, the real wrapper around a scripted adapter. The scripted
 * session surfaces the `agent-prompt` the ACP client would hold once the look said yes, and records how it was answered.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createApprovalsEngine, type ApprovalsEngine } from "../engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../registry.js"
import { createCallGate, type LoadedRules } from "../call-gate/gate.js"
import { installCallGate } from "../call-gate/installed.js"
import { installNativeLines } from "../native-lines/installed.js"
import { withNativeLines } from "../native-lines/wrap.js"
import { parseRulesBlock } from "../rules/parse.js"
import type { RulesInput } from "../rules/types.js"
import { createHarnessRequests } from "../harness-requests/requests.js"
import { installHarnessRequests } from "../harness-requests/installed.js"
import { watchResolutions } from "../harness-requests/wire.js"
import { createSessionEventBus, type SessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, SESSION_ID_ENV, type AgentSessionLike, type SessionsRegistry } from "../../sessions/sessions.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { ALLOW_ONCE_REJECT_ONCE } from "../../__tests__/helpers/held-permission.js"

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const DENY_RM = sealed({ defaults: { rules: { "harness:claude-code/Bash(rm *)": { decision: "deny", exception: "none" } } } })
const ASK_RM = sealed({ defaults: { rules: { "harness:claude-code/Bash(rm *)": "ask" } } })

let tmp: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let registry: SessionsRegistry
let rules: RulesInput

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "native-lines-held-"))
  mkdirSync(join(tmp, "ws"))
  bus = createSessionEventBus()
  engine = createApprovalsEngine({
    homeDir: join(tmp, "approvals"), sessionEvents: bus, channels: [WEB_CLICK_CHANNEL, UI_CARD_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
  })
  registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
  const reader = {
    loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input: rules, sealMissing: false }),
    chainOf: () => ({ agent: { operator: "operator:drafter" }, launchers: [] }),
    knows: () => true,
  }
  const gate = createCallGate({
    ...reader, attestedOperatorOf: () => undefined, findApprovalForCall: q => engine.findApprovalForCall(q),
    consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
  })
  installCallGate(gate)
  installNativeLines(reader)
  const requests = createHarnessRequests({ engine: engine as never })
  installHarnessRequests(requests)
  watchResolutions(bus, requests)
})
afterEach(() => {
  installCallGate(undefined)
  installNativeLines(undefined)
  installHarnessRequests(undefined)
  registry.shutdown()
  engine.dispose()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error(`never became true: ${what}`)
}

/** A Claude Code session started through the real wrapper; its first turn raises one permission prompt. */
async function startThroughWrapper(): Promise<{ outcome: Promise<string>; sessionId: string; started: Array<Record<string, any>> }> {
  const started: Array<Record<string, any>> = []
  let settle!: (o: string) => void
  const outcome = new Promise<string>(r => { settle = r })
  let release: (() => void) | undefined
  const resolver: AgentAdapterResolver = async () => ({
    async startSession(o: Record<string, any>) {
      started.push(o)
      const session: AgentSessionLike = {
        sessionId: "acp-nl-held",
        async *send() {
          yield { kind: "agent-prompt", toolCallId: "tc-1", toolName: "rm -rf x", resolvedToolName: "Bash", text: "Allow?", options: ALLOW_ONCE_REJECT_ONCE, rawInput: { command: "rm -rf x" } }
          await new Promise<void>(r => { release = r })
          yield { kind: "turn-end", reason: "completed" }
        },
        respondPermission(_id, resolution) {
          if ("optionId" in resolution) settle(ALLOW_ONCE_REJECT_ONCE.find(o => o.optionId === resolution.optionId)?.kind?.startsWith("allow") ? "approve" : "deny")
          release?.()
          return true
        },
        async cancel() {},
        async close() { release?.() },
      }
      return session
    },
    commandPreview: "mock",
  })
  const adapter = (await withNativeLines(resolver)("claude-code"))!
  const agentSession = await adapter.startSession({ cwd: join(tmp, "ws"), env: { [SESSION_ID_ENV]: "sess_nl" } } as never)
  const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: join(tmp, "ws"), agentSession, adapterSlug: "claude-code" })
  void registry.sendPrompt(desc.id, "go").catch(() => {})
  return { outcome, sessionId: desc.id, started }
}

describe("a session started under native lines", () => {
  it("is held by the rules without an operator's permissionHold, and a `deny` rule refuses the held prompt", async () => {
    rules = DENY_RM
    const s = await startThroughWrapper()
    expect(s.started[0]?.nativeSettings).toBeDefined()
    expect(registry.get(s.sessionId)?.permissionHold).not.toBe(true)
    await expect(s.outcome).resolves.toBe("deny")
    expect(registry.listPendingPermissions({ sessionId: s.sessionId })).toHaveLength(0)
  })

  it("an `ask` rule keeps the prompt parked and opens the request for the same call; the owner's yes reaches the harness", async () => {
    rules = ASK_RM
    const s = await startThroughWrapper()
    await until(() => registry.listPendingPermissions({ sessionId: s.sessionId }).length === 1, "the parked prompt")
    await until(() => engine.list().some(r => r.target?.startsWith("harness:claude-code/Bash")), "the request")
    const fiche = engine.list().find(r => r.target?.startsWith("harness:claude-code/Bash"))!
    expect(fiche.status).toBe("pending")
    await engine.decideByChannel(fiche.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" })
    await expect(s.outcome).resolves.toBe("approve")
  })

  it("the harness the gate reads for the session is the one the look targets", async () => {
    rules = DENY_RM
    const s = await startThroughWrapper()
    expect(registry.get(s.sessionId)).toMatchObject({ adapterSlug: "claude-code", harness: "claude-code" })
    await s.outcome
  })
})
