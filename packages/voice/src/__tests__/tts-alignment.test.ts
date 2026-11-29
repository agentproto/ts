import { describe, expect, it } from "vitest"
import { TtsAlignment } from "../cascade/tts-alignment.js"

describe("TtsAlignment", () => {
  it("returns nothing heard before any audio played", () => {
    const a = new TtsAlignment({ charsPerSecond: 12 })
    a.text("Hello there. General Kenobi. ")
    a.beginSentence("Hello there.")
    a.addAudio(1000)
    expect(a.split(0)).toEqual({ heardText: "", unheardText: "Hello there. General Kenobi. " })
  })

  it("splits on a sentence boundary when whole sentences were played", () => {
    const a = new TtsAlignment({ charsPerSecond: 12 })
    a.text("Hello there. General Kenobi. ")
    a.beginSentence("Hello there.")
    a.addAudio(1000)
    a.endSentence()
    a.beginSentence("General Kenobi.")
    a.addAudio(1500)
    a.endSentence()
    const r = a.split(1000)
    expect(r.heardText).toBe("Hello there.")
    expect(r.heardText + r.unheardText).toBe("Hello there. General Kenobi. ")
  })

  it("cuts a half-played sentence at a word boundary", () => {
    const a = new TtsAlignment({ charsPerSecond: 12 })
    a.text("one two three four. ")
    a.beginSentence("one two three four.")
    a.addAudio(2000)
    a.endSentence()
    const r = a.split(1000)
    expect(r.heardText).toBe("one two")
    expect(r.heardText + r.unheardText).toBe("one two three four. ")
  })

  it("text still in the brain, never sent to TTS, is unheard", () => {
    const a = new TtsAlignment({ charsPerSecond: 12 })
    a.text("First. Second not spoken yet.")
    a.beginSentence("First.")
    a.addAudio(500)
    a.endSentence()
    const r = a.split(10_000)
    expect(r.heardText).toBe("First.")
    expect(r.unheardText).toBe(" Second not spoken yet.")
  })

  it("estimates continuous-stream audio from the speech rate", () => {
    const a = new TtsAlignment({ charsPerSecond: 5 })
    a.text("aaaa bbbb cccc dddd")
    a.addStreamAudio(5000)
    const r = a.split(1000)
    expect(r.heardText).toBe("aaaa")
    expect(r.heardText + r.unheardText).toBe("aaaa bbbb cccc dddd")
  })

  it("reports total audio delivered", () => {
    const a = new TtsAlignment({ charsPerSecond: 12 })
    a.beginSentence("x")
    a.addAudio(300)
    a.addStreamAudio(200)
    expect(a.deliveredMs()).toBe(500)
  })

  it("finds a sentence whose markdown was stripped before TTS", () => {
    const a = new TtsAlignment({ charsPerSecond: 12 })
    a.text("**Bold** start. Second one. ")
    a.beginSentence("Bold start.")
    a.addAudio(1000)
    a.endSentence()
    a.beginSentence("Second one.")
    a.addAudio(1000)
    a.endSentence()
    const r = a.split(1000)
    expect(r.heardText).toBe("**Bold** start.")
    expect(r.heardText + r.unheardText).toBe("**Bold** start. Second one. ")
  })

  it("a sentence with no audio is never heard", () => {
    const a = new TtsAlignment({ charsPerSecond: 12 })
    a.text("Silent. Next.")
    a.beginSentence("Silent.")
    a.endSentence()
    a.beginSentence("Next.")
    a.addAudio(1000)
    a.endSentence()
    expect(a.split(0).heardText).toBe("")
  })

  it("a silent sentence before a played one does not make the rest unheard", () => {
    const a = new TtsAlignment({ charsPerSecond: 12 })
    a.text("Silent. Next sentence here.")
    a.beginSentence("Silent.")
    a.endSentence()
    a.beginSentence("Next sentence here.")
    a.addAudio(1000)
    a.endSentence()
    const r = a.split(500)
    expect(r.heardText.startsWith("Silent.")).toBe(true)
    expect(r.heardText.length).toBeGreaterThan("Silent.".length)
    expect(r.heardText + r.unheardText).toBe("Silent. Next sentence here.")
  })
})
