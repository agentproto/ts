import { describe, expect, it } from "vitest"
import {
  BACKCHANNEL_DATA,
  MAX_BACKCHANNEL_WORDS,
  applyGain,
  createListeningController,
  createNativeMurmurFilter,
  decideListeningCue,
  isImportantText,
  normalizeListeningCues,
  trimSilence,
} from "../backchannel.js"
import { createCueLimiter } from "../cue-limiter.js"
import { VoiceConfigError } from "../config-error.js"

describe("normalizeListeningCues", () => {
  it("turns true into the defaults", () => {
    const s = normalizeListeningCues(true)!
    expect(s.minGapMs).toBe(15000)
    expect(s.maxPerMinute).toBe(4)
    expect(s.phrases.fr).toEqual(BACKCHANNEL_DATA.fr!.phrases)
  })

  it("is off on false, null or enabled:false", () => {
    expect(normalizeListeningCues(false)).toBeNull()
    expect(normalizeListeningCues(null)).toBeNull()
    expect(normalizeListeningCues({ enabled: false })).toBeNull()
  })

  it("is off when the host switch is off", () => {
    expect(normalizeListeningCues(true, { enabled: false })).toBeNull()
  })

  it("rejects an unknown number range", () => {
    expect(() => normalizeListeningCues({ minGapMs: 100 })).toThrow(VoiceConfigError)
  })

  it("rejects maxPauseMs not above minPauseMs", () => {
    expect(() => normalizeListeningCues({ minPauseMs: 1500, maxPauseMs: 1000 })).toThrow(VoiceConfigError)
  })

  it("accepts custom phrases within the word ceiling", () => {
    const s = normalizeListeningCues({ phrases: { fr: ["oui", "d'accord"] } })!
    expect(s.phrases.fr).toEqual(["oui", "d'accord"])
    expect(MAX_BACKCHANNEL_WORDS).toBe(3)
  })

  it("rejects a phrase over the word ceiling", () => {
    expect(() => normalizeListeningCues({ phrases: { fr: ["one two three four"] } })).toThrow(VoiceConfigError)
  })
})

describe("isImportantText", () => {
  it("is true for a figure", () => {
    expect(isImportantText("we grew 40 percent", { lang: "en" })).toBe(true)
  })

  it("is true for an open sentence on a link word", () => {
    expect(isImportantText("we went to the market and", { lang: "en" })).toBe(true)
  })

  it("is false for a closed, plain sentence", () => {
    expect(isImportantText("we finished the review.", { lang: "en" })).toBe(false)
  })

  it("is false for empty text", () => {
    expect(isImportantText("", { lang: "en" })).toBe(false)
  })
})

describe("decideListeningCue", () => {
  const options = normalizeListeningCues(true)!
  const base = {
    silenceMs: 500,
    runMs: 2000,
    speechS: 12,
    speechSinceCueS: 12,
    nowMs: 100000,
    lang: "en",
  }
  const eager = () => 0.1

  it("returns a cue at an eligible breath", () => {
    const d = decideListeningCue(base, options, createCueLimiter(), eager)
    expect(d.reason).toBe("breath")
    expect(d.cue).toBeTruthy()
  })

  it("refuses while still speaking", () => {
    expect(decideListeningCue({ ...base, silenceMs: 100 }, options, createCueLimiter(), eager).reason).toBe("speaking")
  })

  it("refuses a pause that is too long", () => {
    expect(
      decideListeningCue({ ...base, silenceMs: 5000 }, options, createCueLimiter(), eager).reason,
    ).toBe("pause-too-long")
  })

  it("refuses when the turn-end estimator commits", () => {
    expect(
      decideListeningCue({ ...base, endVerdict: "commit" }, options, createCueLimiter(), eager).reason,
    ).toBe("turn-end")
  })

  it("refuses too early in the answer", () => {
    expect(decideListeningCue({ ...base, speechS: 2 }, options, createCueLimiter(), eager).reason).toBe("too-early")
  })

  it("refuses a short run", () => {
    expect(decideListeningCue({ ...base, runMs: 100 }, options, createCueLimiter(), eager).reason).toBe("short-run")
  })

  it("refuses to talk over important text", () => {
    expect(
      decideListeningCue({ ...base, recentText: "revenue rose 20 percent" }, options, createCueLimiter(), eager)
        .reason,
    ).toBe("important")
  })

  it("declines when the random draw says so", () => {
    const limiter = createCueLimiter()
    expect(decideListeningCue(base, options, limiter, () => 0.99).reason).toBe("declined")
  })

  it("is off without options", () => {
    expect(decideListeningCue(base, null, createCueLimiter(), eager)).toEqual({ cue: null, reason: "off" })
  })
})

describe("pcm helpers", () => {
  const clip = new Uint8Array([0x10, 0x00, 0xf0, 0xff]) // 16, -16

  it("applies gain without mutating the input", () => {
    const out = applyGain(clip, 0.5)
    expect(Array.from(clip)).toEqual([0x10, 0x00, 0xf0, 0xff])
    expect(out).not.toBe(clip)
    expect(out.byteLength).toBe(4)
  })

  it("trims silence around a short utterance", () => {
    const quiet = new Uint8Array(4800)
    const loud = new Uint8Array(240 * 2).fill(0)
    for (let i = 0; i < loud.length; i += 2) {
      loud[i] = 0x00
      loud[i + 1] = 0x40 // 16384
    }
    const pcm = new Uint8Array(quiet.byteLength + loud.byteLength + quiet.byteLength)
    pcm.set(quiet, 0)
    pcm.set(loud, quiet.byteLength)
    pcm.set(quiet, quiet.byteLength + loud.byteLength)
    const trimmed = trimSilence(pcm, { rate: 24000 })
    expect(trimmed.byteLength).toBeLessThan(pcm.byteLength)
  })
})

describe("createListeningController", () => {
  it("decides once per breath and records the cue", () => {
    const options = normalizeListeningCues(true)!
    const c = createListeningController({ options, lang: "fr", rng: () => 0.1 })
    c.voice(9000, 1000)
    const d = c.tick(1500)
    expect(d?.reason).toBe("breath")
    expect(d?.cue).toBeTruthy()
    expect(c.tick(1600)).toBeNull()
    expect(c.sinceLastCueMs(1500)).toBe(0)
  })

  it("quiet is false once the speaker speaks again after a cue", () => {
    const options = normalizeListeningCues(true)!
    const c = createListeningController({ options, lang: "fr", rng: () => 0.1 })
    c.voice(9000, 1000)
    c.tick(1500)
    expect(c.quiet()).toBe(true)
    c.voice(100, 1700)
    expect(c.quiet()).toBe(false)
  })

  it("answerDone resets the answer counters", () => {
    const options = normalizeListeningCues(true)!
    const c = createListeningController({ options, lang: "fr", rng: () => 0.1 })
    c.voice(9000, 1000)
    c.answerDone()
    expect(c.tick(5000)).toBeNull()
  })
})

describe("createNativeMurmurFilter", () => {
  const pcm = new Uint8Array([0x10, 0x00, 0xf0, 0xff])

  it("drops a murmur that starts while the speaker is talking", () => {
    const f = createNativeMurmurFilter({ options: null })
    expect(f.filter(pcm, 0, 0)).toBeNull()
    expect(f.stats.dropped).toBe(1)
  })

  it("softens an allowed murmur", () => {
    const options = normalizeListeningCues(true)!
    const f = createNativeMurmurFilter({ options })
    const out = f.filter(pcm, 0, 0)
    expect(out).not.toBeNull()
    expect(f.stats.kept).toBe(1)
  })

  it("passes a burst that starts in silence untouched", () => {
    const f = createNativeMurmurFilter({ options: null })
    const out = f.filter(pcm, 0, 1000)
    expect(out).toBe(pcm)
  })

  it("lets a long burst through as a real turn", () => {
    const f = createNativeMurmurFilter({ options: null, maxBurstMs: 1200 })
    expect(f.filter(pcm, 0, 0)).toBeNull()
    expect(f.filter(pcm, 1100, 0)).toBeNull()
    expect(f.filter(pcm, 1300, 0)).toBe(pcm)
    expect(f.stats.dropped).toBe(0)
  })
})
