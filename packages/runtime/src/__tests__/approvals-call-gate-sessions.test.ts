/**
 * A `deny` of hooks.json met by the sessions registry itself: a session that holds its permission requests
 * parks the prompt and refuses it; one that does not hold them leaves no pending request behind.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"

const OPTIONS = [
  { optionId: "opt-once", name: "Allow once", kind: "allow_once" },
  { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
]

function promptingSession(requestId: string) {
  const responded: Array<{ requestId: string; resolution: unknown }> = []
  let release: (() => void) | null = null
  const session: AgentSessionLike = {
    sessionId: `acp-${requestId}`,
    pid: 987_654_243,
    async *send() {
      yield { kind: "agent-prompt", toolCallId: requestId, toolName: "Bash", text: 'Allow "Bash"?', options: OPTIONS, rawInput: { command: "git push origin main" } }
      await new Promise<void>(r => { release = r })
      yield { kind: "turn-end", reason: "completed" }
    },
    respondPermission(id, resolution) {
      responded.push({ requestId: id, resolution })
      release?.()
      return true
    },
    async cancel() {},
    async close() { release?.() },
  }
  return { session, responded, finish: () => release?.() }
}

describe("a deny of hooks.json at the sessions registry", () => {
  let tmp: string
  let workspace: string
  let registry: SessionsRegistry

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "call-gate-sessions-"))
    workspace = join(tmp, "ws")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: [{ id: "no-push", plane: "semantic", match: { tool: "Bash", command: "^git push" }, action: "deny" }] }))
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "sessions") })
  })
  afterEach(() => {
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const start = (fake: { session: AgentSessionLike }, permissionHold: boolean) => {
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: fake.session, adapterSlug: "claude-code", ...(permissionHold ? { permissionHold: true } : {}), label: "s" })
    void registry.sendPrompt(desc.id, "go").catch(() => {})
    return desc.id
  }

  it("a session that holds its requests: the prompt is refused and nothing stays pending", async () => {
    const fake = promptingSession("perm-held")
    start(fake, true)
    await new Promise<void>(r => { const t = setInterval(() => { if (fake.responded.length > 0) { clearInterval(t); r() } }, 10) })
    expect(fake.responded).toHaveLength(1)
    expect(fake.responded[0]).toMatchObject({ requestId: "perm-held", resolution: { optionId: "opt-reject" } })
    expect(registry.listPendingPermissions()).toHaveLength(0)
  })

  it("a session that does not hold its requests: no pending request is left behind", async () => {
    const fake = promptingSession("perm-free")
    const id = start(fake, false)
    await new Promise(r => setTimeout(r, 150))
    expect(registry.listPendingPermissions({ sessionId: id })).toHaveLength(0)
    expect(fake.responded).toEqual([])
    fake.finish()
  })
})
