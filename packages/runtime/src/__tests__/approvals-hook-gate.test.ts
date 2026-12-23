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

function writeGate(exitCode: number): void {
  mkdirSync(join(workspace, ".agentproto"), { recursive: true })
  writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: [{ id: "push-gate", plane: "semantic", match: { tool: "Bash", command: "^git push" }, action: "gate", gate: { command: "node", args: ["-e", `process.exit(${exitCode})`] } }] }))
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
  // The shell command and the rules both finish well inside this window.
  for (let i = 0; i < 100 && responded.length === 0; i++) await new Promise(r => setTimeout(r, 20))
  await new Promise(r => setTimeout(r, 300))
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

describe("a hooks.json gate that passes does not lift a rule", () => {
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
