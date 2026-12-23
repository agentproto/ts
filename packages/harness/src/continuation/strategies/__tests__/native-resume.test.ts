import { afterEach, describe, expect, it, vi } from "vitest"
import type { AcquireContext } from "../../types.js"
import {
  __resetNativeResumeForTests,
  configureNativeResume,
  nativeResumeStrategy,
} from "../native-resume.js"

function setup(resumeError: Error) {
  const start = vi.fn(async (opts?: { resumeSessionId?: string }) => {
    if (opts?.resumeSessionId) throw resumeError
    return { sessionId: "fresh" }
  })
  const forget = vi.fn(async () => {})
  configureNativeResume({ load: async () => "t-1", save: async () => {}, forget })
  const ctx = {
    runtime: { definition: {}, start },
    turnCtx: { conversation: "c-1", operator: "o-1" },
    startOptions: {},
  } as unknown as AcquireContext
  return { start, forget, ctx }
}

describe("native-resume when the resume fails", () => {
  afterEach(() => {
    __resetNativeResumeForTests()
    vi.restoreAllMocks()
  })

  it("keeps the pinned id and starts nothing fresh while another client holds the thread", async () => {
    // Wrapped the way the driver wraps a spawn failure: the data is on `cause`.
    const error = new Error("spawn failed", {
      cause: Object.assign(new Error("refused"), { data: { reason: "thread_active_writer" } }),
    })
    const { start, forget, ctx } = setup(error)
    await expect(nativeResumeStrategy.acquire(ctx)).rejects.toBe(error)
    expect(start).toHaveBeenCalledTimes(1)
    expect(forget).not.toHaveBeenCalled()
  })

  it("still forgets the id and starts fresh when the agent rejects it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const { start, forget, ctx } = setup(new Error("session not found"))
    await expect(nativeResumeStrategy.acquire(ctx)).resolves.toMatchObject({ sessionId: "fresh" })
    expect(start).toHaveBeenCalledTimes(2)
    expect(forget).toHaveBeenCalledTimes(1)
  })
})
