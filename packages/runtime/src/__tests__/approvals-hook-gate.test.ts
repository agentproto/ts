/**
 * hooks.json lives in the workspace, so an agent can write a `gate` whose command is `true`. A `gate` may refuse, never
 * lift a rule: a passing gate approves only a prompt no written rule has a say over. Real registry, real shell command.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"

const OPTIONS = [
  { optionId: "opt-once", name: "Allow once", kind: "allow_once" },
  { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
]
let tmp: string
let workspace: string
let rules: RulesInput | "unreadable" | undefined

const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })

function writeGate(exitCode: number, delayMs = 0): void {
  mkdirSync(join(workspace, ".agentproto"), { recursive: true })
  writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: [{ id: "push-gate", plane: "semantic", match: { tool: "Bash", command: "^git push" }, action: "gate", gate: { command: "node", args: ["-e", delayMs > 0 ? `setTimeout(() => process.exit(${exitCode}), ${delayMs})` : `process.exit(${exitCode})`] } }] }))
  writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
}

async function run(id: string) {
  const responded: Array<{ requestId: string; resolution: unknown }> = []
  let release: (() => void) | null = null
  const session: AgentSessionLike = {
    sessionId: id,
    pid: 4242,
    async *send() {
      yield { kind: "agent-prompt", toolCallId: id, toolName: "Bash", text: 'Allow "Bash"?', options: OPTIONS, rawInput: { command: "git push origin main" } }
      await new Promise<void>(r => { release = r })
      yield { kind: "turn-end", reason: "completed" }
    },
    respondPermission(rid, resolution) { responded.push({ requestId: rid, resolution }); release?.(); return true },
    async cancel() {},
    async close() { release?.() },
  }
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "sessions") })
  const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: session, adapterSlug: "claude-code", permissionHold: true, label: "held" })
  void registry.sendPrompt(desc.id, "go").catch(() => {})
  // Wait on what the session shows, not on a fixed sleep: an answer reached the driver, or the gate said it settled (a held prompt says so).
  const settled = (): boolean => responded.length > 0 || registry.readOutputTail(desc.id, 80).some(l => /stays held|\[gate\] failed/.test(l))
  for (let i = 0; i < 1500 && !settled(); i++) await new Promise(r => setTimeout(r, 20))
  await new Promise(r => setTimeout(r, 50))
  return { registry, responded }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "hook-gate-"))
  workspace = join(tmp, "ws")
  mkdirSync(workspace, { recursive: true })
  rules = undefined
  installCallGate(createCallGate({
    loadRules: async (): Promise<LoadedRules | "unreadable"> => (rules === "unreadable" ? "unreadable" : { input: rules ?? none, sealMissing: false }),
    chainOf: () => ({ agent: { operator: "operator:writer" }, launchers: [] }),
    attestedOperatorOf: () => "operator:writer",
    findApprovalForCall: () => undefined,
  }))
})
afterEach(() => {
  installCallGate(undefined)
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe("a hooks.json gate never lifts a rule, and a failing one refuses even where a rule allows", () => {
  it("a rule `ask` for the owner: the prompt stays held, nothing is approved", async () => {
    rules = sealed({ defaults: { "*": "ask", approver: ["owner"] } })
    writeGate(0)
    const { registry, responded } = await run("tc-ask")
    expect(responded).toEqual([])
    expect(registry.listPendingPermissions().map(p => p.id)).toEqual(["tc-ask"])
    registry.shutdown()
  })

  it("a rule `deny`: refused, with a passing gate", async () => {
    rules = sealed({ defaults: { "*": "deny" } })
    writeGate(0)
    const { registry, responded } = await run("tc-deny")
    expect(responded).toHaveLength(1)
    expect(responded[0]).toMatchObject({ requestId: "tc-deny", resolution: { optionId: "opt-reject" } })
    registry.shutdown()
  })

  it("rules that cannot be read: the prompt stays held, with a passing gate", async () => {
    rules = "unreadable"
    writeGate(0)
    const { registry, responded } = await run("tc-unreadable")
    expect(responded).toEqual([])
    expect(registry.listPendingPermissions()).toHaveLength(1)
    registry.shutdown()
  })

  it("a rule `allow` does not outrun a failing command: refused", async () => {
    rules = sealed({ defaults: { "*": "allow" } })
    writeGate(1)
    const { registry, responded } = await run("tc-allow-fail")
    expect(responded).toHaveLength(1)
    expect(responded[0]).toMatchObject({ requestId: "tc-allow-fail", resolution: { optionId: "opt-reject" } })
    registry.shutdown()
  })

  it("a rule `allow` with a passing command: approved, once", async () => {
    rules = sealed({ defaults: { "*": "allow" } })
    writeGate(0)
    const { registry, responded } = await run("tc-allow-pass")
    expect(responded).toEqual([{ requestId: "tc-allow-pass", resolution: { optionId: "opt-once" } }])
    registry.shutdown()
  })

  it("a rule `deny` answers at once, without waiting for a slow command", async () => {
    rules = sealed({ defaults: { "*": "deny" } })
    writeGate(0, 4000)
    const started = Date.now()
    const { registry, responded } = await run("tc-slow")
    expect(responded).toHaveLength(1)
    expect(responded[0]).toMatchObject({ resolution: { optionId: "opt-reject" } })
    expect(Date.now() - started).toBeLessThan(3500)
    registry.shutdown()
  })

  it("no written rule: a passing gate approves, as before", async () => {
    rules = undefined
    writeGate(0)
    const { registry, responded } = await run("tc-none")
    expect(responded).toEqual([{ requestId: "tc-none", resolution: { optionId: "opt-once" } }])
    registry.shutdown()
  })

  it("a failing gate refuses, whatever the rule says", async () => {
    rules = sealed({ defaults: { "*": "ask", approver: ["owner"] } })
    writeGate(1)
    const { registry, responded } = await run("tc-fail")
    expect(responded).toEqual([{ requestId: "tc-fail", resolution: { optionId: "opt-reject" } }])
    registry.shutdown()
  })
})
