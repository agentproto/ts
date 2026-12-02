import { describe, expect, it, vi } from "vitest"
import { createReplyHold, type ReplyHoldEstimator } from "../reply-hold.js"

function stubEstimator(action: "wait" | "commit" = "commit", reason = "ok") {
  const noteResume = vi.fn()
  const noteTurnEnd = vi.fn()
  const verdict = vi.fn(() => ({ action, reason }))
  const estimator: ReplyHoldEstimator = { noteResume, noteTurnEnd, verdict }
  return { estimator, noteResume, noteTurnEnd, verdict }
}

const frame = (s: string) => s

describe("createReplyHold", () => {
  it("lets frames through while no turn is pending", () => {
    const { estimator } = stubEstimator()
    const hold = createReplyHold<string>({ estimator })
    expect(hold.push(frame("a"), 0)).toEqual(["a"])
  })

  it("holds, then releases the frames in order on a commit", () => {
    const { estimator, noteTurnEnd } = stubEstimator("commit")
    const hold = createReplyHold<string>({ estimator })
    hold.onSpeakerTranscript("hello there", 1000)
    hold.onSpeakerFrame(true, 1000)
    expect(hold.push(frame("a"), 1100)).toEqual([])
    expect(hold.push(frame("b"), 1200)).toEqual([])
    expect(hold.holding).toBe(true)
    const out = hold.tick(1300)
    expect(out?.frames).toEqual(["a", "b"])
    expect(out?.verdict.action).toBe("commit")
    expect(noteTurnEnd).toHaveBeenCalledWith(false)
    expect(hold.holding).toBe(false)
  })

  it("passes the rest of the reply straight through once released", () => {
    const { estimator } = stubEstimator("commit")
    const hold = createReplyHold<string>({ estimator })
    hold.onSpeakerTranscript("done", 1000)
    hold.onSpeakerFrame(true, 1000)
    hold.push(frame("a"), 1100)
    hold.tick(1300)
    expect(hold.push(frame("b"), 1400)).toEqual(["b"])
  })

  it("drops a held reply when the speaker goes on", () => {
    const { estimator } = stubEstimator("wait")
    const hold = createReplyHold<string>({ estimator })
    hold.onSpeakerTranscript("partial", 1000)
    hold.onSpeakerFrame(true, 1000)
    hold.push(frame("a"), 1100)
    hold.onSpeakerFrame(true, 1300)
    expect(hold.stats.dropped).toBe(1)
    expect(hold.tick(5000)).toBeNull()
  })

  it("waits while the verdict says wait", () => {
    const { estimator } = stubEstimator("wait")
    const hold = createReplyHold<string>({ estimator })
    hold.onSpeakerTranscript("maybe", 1000)
    hold.onSpeakerFrame(true, 1000)
    hold.push(frame("a"), 1100)
    expect(hold.tick(1300)).toBeNull()
    expect(hold.holding).toBe(true)
  })

  it("does not decide before the speech grace window", () => {
    const { estimator, verdict } = stubEstimator("commit")
    const hold = createReplyHold<string>({ estimator })
    hold.onSpeakerTranscript("done", 1000)
    hold.onSpeakerFrame(true, 1000)
    hold.push(frame("a"), 1000)
    expect(hold.tick(1100)).toBeNull()
    expect(verdict).not.toHaveBeenCalled()
  })

  it("does not decide until the transcript arrived (or its timeout)", () => {
    const { estimator, verdict } = stubEstimator("commit")
    const hold = createReplyHold<string>({ estimator })
    hold.onSpeakerFrame(true, 1000)
    hold.push(frame("a"), 1000)
    expect(hold.tick(2500)).toBeNull()
    expect(verdict).not.toHaveBeenCalled()
    expect(hold.tick(9000)?.verdict.reason).toBe("max-hold")
  })

  it("commits on max-hold whatever the estimator says", () => {
    const { estimator, verdict } = stubEstimator("wait")
    const hold = createReplyHold<string>({ estimator, maxHoldMs: 3000 })
    hold.onSpeakerTranscript("talking", 1000)
    hold.onSpeakerFrame(true, 1000)
    hold.push(frame("a"), 1000)
    expect(hold.tick(4100)?.verdict.reason).toBe("max-hold")
    expect(verdict).not.toHaveBeenCalled()
  })

  it("respects defer until its deadline", () => {
    const { estimator, verdict } = stubEstimator("commit")
    const hold = createReplyHold<string>({ estimator })
    hold.onSpeakerTranscript("done", 1000)
    hold.onSpeakerFrame(true, 1000)
    hold.push(frame("a"), 1000)
    hold.defer(5000, 1000)
    expect(hold.tick(2000)).toBeNull()
    expect(verdict).not.toHaveBeenCalled()
    expect(hold.tick(5001)?.verdict.action).toBe("commit")
  })

  it("learns a resumed pause and reports it on turn end", () => {
    const { estimator, noteResume, noteTurnEnd } = stubEstimator("commit")
    const hold = createReplyHold<string>({ estimator, resumeMinMs: 1000, resumeMaxMs: 10000 })
    hold.onSpeakerFrame(true, 1000)
    hold.onSpeakerFrame(true, 2500) // 1500 ms pause resumed
    hold.onSpeakerTranscript("done", 2600)
    hold.push(frame("a"), 2600)
    hold.tick(2900)
    expect(noteResume).toHaveBeenCalledWith(1500)
    expect(noteTurnEnd).toHaveBeenCalledWith(true)
  })

  it("onInterrupt drops a held reply without firing", () => {
    const { estimator } = stubEstimator("wait")
    const hold = createReplyHold<string>({ estimator })
    hold.onSpeakerFrame(true, 1000)
    hold.push(frame("a"), 1000)
    hold.onInterrupt()
    expect(hold.holding).toBe(false)
    expect(hold.tick(5000)).toBeNull()
  })
})
