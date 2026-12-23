import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"

/** Per-test `session/load` answer; receives the 1-based attempt number. */
let onLoad: (attempt: number) => void = () => {}
let loads = 0
let connected = true

vi.mock("@agentproto/acp/client", () => ({
  createAcpClient: vi.fn(async () => ({
    isConnected: () => connected,
    onDisconnect() {},
    async loadSession(params: { sessionId: string }) {
      loads++
      onLoad(loads)
      return { sessionId: params.sessionId }
    },
  })),
}))

import { createAcpProtocolArm } from "../acp-client.js"

function refusal(data: unknown, message = "refused"): Error {
  return Object.assign(new Error(message), { code: -32600, data })
}
const activeWriter = () => refusal({ reason: "thread_active_writer", threadId: "t-1" })

function resume(signal = new AbortController().signal) {
  const child = { stdin: new PassThrough(), stdout: new PassThrough() } as unknown as ChildProcess
  const arm = createAcpProtocolArm({ child, cwd: "/work" })
  const outcome = arm
    .connect({ env: {}, abortSignal: signal, cwd: "/work", resumeSessionId: "t-1" })
    .then(
      () => ({ sessionId: arm.sessionId, error: undefined }),
      (error: Error & { code?: number; data?: unknown }) => ({ sessionId: undefined, error }),
    )
  return outcome
}

describe("AcpProtocolArm.connect: resume of a thread with an active writer", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    loads = 0
    connected = true
    onLoad = () => {}
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("waits for the previous writer to go away, then resumes the same session", async () => {
    onLoad = attempt => {
      if (attempt <= 3) throw activeWriter()
    }
    const outcome = resume()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await outcome).toEqual({ sessionId: "t-1", error: undefined })
    expect(loads).toBe(4)
  })

  it("gives up after about 20 s with an error naming the session and keeping the reason", async () => {
    onLoad = () => {
      throw activeWriter()
    }
    let settled = false
    const outcome = resume().finally(() => (settled = true))
    await vi.advanceTimersByTimeAsync(18_000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(settled).toBe(true)
    const { error } = await outcome
    expect(error?.message).toContain("t-1 is still open in another client after waiting 20s")
    expect(error).toMatchObject({ code: -32600, data: { reason: "thread_active_writer" } })
  })

  it("does not retry another error, even when its text reads the same", async () => {
    onLoad = () => {
      throw refusal({ reason: "other" }, "This Codex session is in use by another Codex client")
    }
    const { error } = await resume()
    expect(error?.message).toBe("This Codex session is in use by another Codex client")
    expect(loads).toBe(1)
  })

  it("propagates a different error met while waiting", async () => {
    onLoad = attempt => {
      throw attempt === 1 ? activeWriter() : new Error("session not found")
    }
    const outcome = resume()
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await outcome).error?.message).toBe("session not found")
    expect(loads).toBe(2)
  })

  it("reports the refusal, not a lost connection, when the agent dies while waiting", async () => {
    onLoad = attempt => {
      if (attempt === 1) throw activeWriter()
      connected = false
      throw new Error("ACP connection closed")
    }
    const outcome = resume()
    await vi.advanceTimersByTimeAsync(1_000)
    const { error } = await outcome
    expect(error?.message).not.toMatch(/connection closed/)
    expect(error).toMatchObject({ data: { reason: "thread_active_writer" } })
  })

  it("stops waiting as soon as the start is aborted", async () => {
    onLoad = () => {
      throw activeWriter()
    }
    const abort = new AbortController()
    const outcome = resume(abort.signal)
    await vi.advanceTimersByTimeAsync(500)
    abort.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect((await outcome).error).toMatchObject({ data: { reason: "thread_active_writer" } })
    expect(loads).toBeLessThanOrEqual(2)
  })
})
