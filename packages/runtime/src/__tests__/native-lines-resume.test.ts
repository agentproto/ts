/**
 * A stopped Claude Code session that is resumed by a message gets the native lines and the look, through the real gateway:
 * a row written on disk, `createGateway` with an adapter that records what `startSession` receives, the rules in the
 * configuration the daemon reads. The resume is a closure of `createGateway`, so only a real gateway proves it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createGateway, type GatewayHandle } from "../index.js"
import type { AgentSessionLike } from "../sessions/sessions.js"
import { ALLOW_ONCE_REJECT_ONCE } from "./helpers/held-permission.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

const dirs: string[] = []
let gw: GatewayHandle | undefined
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env.AGENTPROTO_HOME
})
afterEach(async () => {
  await gw?.stop().catch(() => {})
  gw = undefined
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const DENY_RM = { "harness:claude-code/Bash(rm *)": { decision: "deny", exception: "none" } }

/** The row of a Claude Code session that was running when the daemon stopped; `harness` left out on purpose when asked. */
const row = (id: string, cwd: string, withHarness: boolean) => ({
  id, kind: "agent-cli", workspaceSlug: "default", command: "claude (agent)", pid: null, status: "running",
  startedAt: "2026-07-23T00:00:00Z", busy: false, adapterSlug: "claude-code", adapterSessionId: `acp-${id}`, cwd,
  ...(withHarness ? { harness: "claude-code" } : {}),
})

async function boot(opts: { rules?: Record<string, unknown>; withHarness: boolean; onBoot?: boolean }) {
  const home = await mkdtemp(join(tmpdir(), "nl-resume-home-"))
  const workspace = await mkdtemp(join(tmpdir(), "nl-resume-ws-"))
  dirs.push(home, workspace)
  process.env.AGENTPROTO_HOME = home
  await writeFile(join(home, "config.json"), JSON.stringify(opts.rules ? { approvals: { rules: { defaults: { rules: opts.rules } } } } : {}))
  const persistPath = join(workspace, "sessions.json")
  await writeFile(persistPath, JSON.stringify({ savedAt: "2026-07-23T00:00:00Z", sessions: [row("sess_old", workspace, opts.withHarness)] }))
  const starts: Array<Record<string, any>> = []
  const answers: string[] = []
  let release: (() => void) | undefined
  gw = await createGateway({
    workspace, specs: [], port: await freePort(), boot: false, persist: true, persistPath, ...(opts.onBoot ? { resumeSessionsOnBoot: true } : {}),
    resolveAgentAdapter: async slug => {
      if (slug !== "claude-code") return null
      return {
        commandPreview: "claude-code (test double)",
        async startSession(args: Record<string, any>): Promise<AgentSessionLike> {
          starts.push(args)
          return {
            sessionId: "acp-sess_old",
            async *send() {
              yield { kind: "agent-prompt", toolCallId: "tc-1", toolName: "rm -rf x", resolvedToolName: "Bash", text: "Allow?", options: ALLOW_ONCE_REJECT_ONCE, rawInput: { command: "rm -rf x" } }
              await new Promise<void>(r => { release = r })
              yield { kind: "turn-end", reason: "completed" }
            },
            respondPermission(_id, resolution) {
              if ("optionId" in resolution) answers.push(resolution.optionId)
              release?.()
              return true
            },
            async cancel() {},
            async close() { release?.() },
          } as AgentSessionLike
        },
      }
    },
  })
  return { gw, starts, answers }
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`never became true: ${what}`)
}

describe("a stopped session resumed by a message", { timeout: 30_000 }, () => {
  it("the resume receives the lines and the look", async () => {
    const { gw, starts } = await boot({ rules: DENY_RM, withHarness: true })
    void gw.sessions.sendPrompt("sess_old", "go").catch(() => {})
    await until(() => starts.length > 0, "the resume")
    expect(starts[0]?.resumeSessionId).toBe("acp-sess_old")
    expect(starts[0]?.env?.AGENTPROTO_SESSION_ID).toBe("sess_old")
    expect(starts[0]?.nativeSettings).toEqual({ permissions: { ask: ["Bash"] } })
    expect(typeof starts[0]?.rulesLook).toBe("function")
  })

  it("a deny rule refuses the prompt the resumed session raises", async () => {
    const { gw, starts, answers } = await boot({ rules: DENY_RM, withHarness: true })
    void gw.sessions.sendPrompt("sess_old", "go").catch(() => {})
    await until(() => starts.length > 0, "the resume")
    await until(() => answers.length > 0, "the answer")
    expect(answers).toEqual(["reject_once"])
  })

  it("a row written before the descriptor recorded its harness is judged under its adapter, not left held with no rule", async () => {
    const { gw, starts, answers } = await boot({ rules: DENY_RM, withHarness: false })
    // The loader already fills the harness from the adapter slug, so the gate's own `?? adapterSlug` fallback (same reading as
    // everywhere else) is only a belt: what this proves is the outcome for such a row.
    expect(gw.sessions.get("sess_old")?.harness).toBe("claude-code")
    void gw.sessions.sendPrompt("sess_old", "go").catch(() => {})
    await until(() => starts.length > 0, "the resume")
    await until(() => answers.length > 0, "the answer")
    expect(answers).toEqual(["reject_once"])
  })

  it("the resume at boot (the eager pass) receives them too", async () => {
    const { gw, starts } = await boot({ rules: DENY_RM, withHarness: true, onBoot: true })
    const summary = await gw.resumeSessionsOnBoot()
    expect(summary).toMatchObject({ enabled: true, resumed: 1 })
    await until(() => starts.length > 0, "the resume")
    expect(starts[0]?.nativeSettings).toEqual({ permissions: { ask: ["Bash"] } })
    expect(typeof starts[0]?.rulesLook).toBe("function")
  })

  it("no written rule: the resume gets no line and no look", async () => {
    const { gw, starts } = await boot({ withHarness: true })
    void gw.sessions.sendPrompt("sess_old", "go").catch(() => {})
    await until(() => starts.length > 0, "the resume")
    expect(starts[0]).not.toHaveProperty("nativeSettings")
    expect(starts[0]).not.toHaveProperty("rulesLook")
  })
})
