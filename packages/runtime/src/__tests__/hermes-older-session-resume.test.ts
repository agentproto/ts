/**
 * A hermes session older than private homes: its config dir exists, its
 * conversation is in the operator's home, which a respawn no longer uses. No
 * path may ask hermes to load it (it answers `not_found`), and none may go on
 * blank without saying so: the revivals carry the transcript over, a plain
 * `agent_start` refuses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createGateway } from "../index.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { spawnAgentSession } from "../spawn/session-spawn.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

interface Start {
  resumeSessionId?: string
  configDir?: string
}

let tmp: string
let starts: Start[]
let sent: string[]

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "hermes-older-"))
  vi.stubEnv("HOME", tmp)
  starts = []
  sent = []
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(tmp, { recursive: true, force: true })
})

let counter = 0
const fakeSession = (): AgentSessionLike => ({
  sessionId: `h_${counter++}`,
  async *send(message): AsyncIterable<AgentStreamEvent> {
    sent.push(JSON.stringify(message))
    yield { kind: "turn-end", reason: "completed" }
  },
  async cancel() {},
  async close() {},
})

const resolver =
  (reject?: string): AgentAdapterResolver =>
  async () => ({
    commandPreview: "hermes",
    async startSession(opts) {
      starts.push(opts)
      if (reject && opts.resumeSessionId) throw new Error(reject)
      return fakeSession()
    },
  })

/** A session dir, prepared as a private home or left as an older one. */
function dirOf(kind: "private" | "older"): string {
  const dir = join(tmp, kind)
  mkdirSync(dir, { recursive: true })
  if (kind === "private") writeFileSync(join(dir, ".agentproto-hermes-home.json"), "{}")
  return dir
}

function writeTranscript(sessionId: string): void {
  const dir = join(tmp, ".agentproto", "sessions", sessionId)
  mkdirSync(dir, { recursive: true })
  const events = [
    { kind: "user-prompt", text: "The codeword is MANGO." },
    { kind: "text-delta", text: "Noted." },
    { kind: "turn-end", reason: "completed" },
  ]
  writeFileSync(
    join(dir, "events.jsonl"),
    events.map((e, i) => JSON.stringify({ seq: i + 1, ts: "2026-07-24T00:00:00.000Z", ...e })).join("\n") + "\n",
  )
}

function ended(configDir: string) {
  const registry = createSessionsRegistry({ persist: false })
  const prev = registry.spawnAgent({
    workspaceSlug: "default",
    cwd: tmp,
    agentSession: fakeSession(),
    adapterSlug: "hermes",
    adapterConfigDir: configDir,
  })
  writeTranscript(prev.id)
  registry.kill(prev.id)
  return { registry, prev }
}

describe("forced restart (cron, inbound message, boot)", () => {
  it("starts an older session fresh, in a directory of its own, with the transcript", async () => {
    const { registry, prev } = ended(dirOf("older"))
    const { desc, resumeFallback } = await restartAgentSession(registry, resolver(), prev, { forceAgentResume: true })
    expect(starts).toHaveLength(1)
    expect(starts[0]?.resumeSessionId).toBeUndefined()
    // The old directory stays unmarked, so its transcript is still read where it is.
    expect(starts[0]?.configDir).toContain(desc.id)
    expect(resumeFallback).toBe(true)
    expect(desc.resumeVia).toBe("fresh: this session is older than hermes's private homes")
    expect(desc.pendingResumeContext).toContain("MANGO")
    registry.shutdown()
  })

  it("resumes natively from a private home", async () => {
    const { registry, prev } = ended(dirOf("private"))
    const { desc, resumeFallback } = await restartAgentSession(registry, resolver(), prev, { forceAgentResume: true })
    expect(starts).toMatchObject([{ resumeSessionId: prev.adapterSessionId, configDir: join(tmp, "private") }])
    expect(desc.resumeVia).toBe("resumed via ACP")
    expect(resumeFallback).toBeUndefined()
    registry.shutdown()
  })
})

describe("agent_start with resumeSessionId", () => {
  const start = (registry: ReturnType<typeof ended>["registry"], id: string, reject?: string) =>
    spawnAgentSession({ registry, resolveAgentAdapter: resolver(reject) }, {
      adapter: "hermes",
      cwd: tmp,
      resumeSessionId: id,
    } as never)

  it("refuses an older session, and an id agentproto never started", async () => {
    const { registry, prev } = ended(dirOf("older"))
    for (const id of [prev.id, "20260101_unknown"]) {
      const result = await start(registry, id)
      expect(result).toMatchObject({ ok: false, code: "resume_conversation_unavailable" })
      expect(result.ok ? "" : result.message).toContain("session_restart")
    }
    expect(starts).toEqual([])
    registry.shutdown()
  })

  it("keeps the private home on the resumed session, so the next resume finds it", async () => {
    const { registry, prev } = ended(dirOf("private"))
    const result = await start(registry, prev.id)
    expect(result.ok && registry.get(result.descriptor.id)?.adapterConfigDir).toBe(join(tmp, "private"))
    registry.shutdown()
  })

  it("starts blank with a warning when hermes no longer has the conversation", async () => {
    const { registry, prev } = ended(dirOf("private"))
    const result = await start(registry, prev.id, "Internal error: not_found")
    expect(result.ok).toBe(true)
    expect(starts.map(s => s.resumeSessionId)).toEqual([prev.adapterSessionId, undefined])
    expect(JSON.stringify(result.ok && result.warnings)).toContain("started blank, without its context")
    // The blank start runs in a dir of its own, and the row says so.
    expect(result.ok && registry.get(result.descriptor.id)?.adapterConfigDir).toBe(starts[1]?.configDir)
    expect(starts[1]?.configDir).not.toBe(join(tmp, "private"))
    registry.shutdown()
  })
})

describe("resume on prompt after a daemon restart", () => {
  async function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = createServer()
      srv.once("error", reject)
      srv.listen(0, "127.0.0.1", () => {
        const { port } = srv.address() as AddressInfo
        srv.close(() => resolve(port))
      })
    })
  }

  it.each(["older", "private"] as const)("%s home", async kind => {
    const id = `sess_${kind}`
    const persistPath = join(tmp, "sessions.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-07-24T00:00:00Z",
        sessions: [
          {
            id,
            kind: "agent-cli",
            workspaceSlug: "default",
            command: "hermes (agent)",
            pid: null,
            status: "running",
            startedAt: "2026-07-24T00:00:00Z",
            busy: false,
            adapterSlug: "hermes",
            adapterSessionId: "conv-1",
            adapterConfigDir: dirOf(kind),
            cwd: tmp,
          },
        ],
      }),
    )
    writeTranscript(id)
    const gateway = await createGateway({
      workspace: tmp,
      specs: [],
      port: await freePort(),
      boot: false,
      persistPath,
      resolveAgentAdapter: resolver(),
    })
    try {
      await gateway.sessions.sendPrompt(id, "continue")
      expect(starts).toHaveLength(1)
      expect(starts[0]?.configDir).toBe(join(tmp, kind))
      expect(starts[0]?.resumeSessionId).toBe(kind === "private" ? "conv-1" : undefined)
      expect(sent).toHaveLength(1)
      expect(sent[0]!.includes("MANGO")).toBe(kind === "older")
    } finally {
      await gateway.stop()
    }
  })
})
