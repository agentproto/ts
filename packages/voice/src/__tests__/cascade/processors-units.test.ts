import { describe, expect, it, vi } from "vitest"
import { BargeInDetector } from "../../cascade/barge-in.js"
import { UtteranceBuffer } from "../../cascade/utterance-buffer.js"
import { SttStreamState } from "../../cascade/stt-stream-state.js"

const pcm = (n: number) => new Int16Array(n).fill(1000)

describe("UtteranceBuffer", () => {
  const make = () => new UtteranceBuffer({ sampleRate: 1000, silenceEndMs: 100, preRollSamples: 200 })

  it("drain keeps only the end-of-speech silence of the quiet tail", () => {
    const b = make()
    b.append(pcm(300))
    b.markLoud(1, 300, 0)
    b.append(pcm(250))
    b.markQuiet(250)
    const out = b.drain()
    expect(out.length).toBe(300 + 100)
    expect(b.samples).toBe(0)
    expect(b.speechSamples).toBe(0)
  })

  it("trims leading silence down to the pre-roll", () => {
    const b = make()
    for (let i = 0; i < 6; i++) {
      b.append(pcm(100))
      b.markQuiet(100)
    }
    b.trimLeadingSilence()
    expect(b.samples).toBe(200)
  })

  it("tail returns the last samples, oldest first", () => {
    const b = make()
    b.append(Int16Array.from([1, 2, 3]))
    b.append(Int16Array.from([4, 5]))
    expect(b.tail(3).flatMap(c => [...c])).toEqual([3, 4, 5])
  })
})

describe("BargeInDetector", () => {
  const make = () => new BargeInDetector({ enabled: true, minSpeechMs: 100, guardMs: 50, rms: 1000, gapMs: 80 })

  it("fires once after enough continuous speech past the echo guard, then is spent", () => {
    const d = make()
    d.beginTurn(() => undefined)
    const trigger = vi.fn()
    d.arm(trigger)
    d.turnAudioAt = 1
    d.guardFromAt = 0
    let fire
    for (let t = 100; t <= 300 && !fire; t += 20) fire = d.detect(2000, t, 20, true)
    expect(fire).toBeDefined()
    expect(fire!.speechMs).toBeGreaterThanOrEqual(100)
    expect(d.detect(2000, 400, 20, true)).toBeUndefined()
  })

  it("ignores speech before audio started and inside the guard", () => {
    const d = make()
    d.beginTurn(() => undefined)
    d.arm(() => undefined)
    expect(d.detect(2000, 100, 20, true)).toBeUndefined()
    d.turnAudioAt = 1
    d.guardFromAt = 1000
    expect(d.detect(2000, 1020, 20, true)).toBeUndefined()
    expect(d.runStart).toBe(0)
  })

  it("a long dip breaks the run", () => {
    const d = make()
    d.beginTurn(() => undefined)
    d.arm(() => undefined)
    d.turnAudioAt = 1
    d.detect(2000, 100, 20, true)
    expect(d.runStart).toBeGreaterThan(0)
    d.detect(10, 300, 20, true)
    expect(d.runStart).toBe(0)
  })
})

describe("SttStreamState", () => {
  it("without a streaming session every utterance goes to file STT", () => {
    const s = new SttStreamState(undefined, 2000, 100)
    expect(s.take()).toEqual({ final: null, why: "disabled", dirtyCause: null })
  })
})
