import { describe, expect, it } from "vitest"
import { LinearResampler, floatToPcm16, pcm16Ms, pcm16ToFloat } from "../audio.js"

describe("pcm helpers", () => {
  it("converts float to PCM16 with clipping and back", () => {
    const pcm = floatToPcm16(Float32Array.from([0, 1, -1, 2, -2, 0.5]))
    expect(Array.from(pcm)).toEqual([0, 32767, -32768, 32767, -32768, 16384])
    expect(pcm16ToFloat(Int16Array.from([0, -32768, 16384]))[1]).toBe(-1)
  })
  it("measures PCM16 duration", () => {
    expect(pcm16Ms(48_000, 24_000)).toBe(1000)
  })
})

describe("LinearResampler", () => {
  const sine = (n: number, rate: number) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * 300 * i) / rate))
  const concat = (parts: Float32Array[]) => Float32Array.from(parts.flatMap(p => Array.from(p)))

  it("passes through at equal rates", () => {
    const x = sine(100, 16_000)
    expect(new LinearResampler(16_000, 16_000).process(x)).toBe(x)
  })
  it("downsamples 48 kHz to 16 kHz by about a third", () => {
    const out = new LinearResampler(48_000, 16_000).process(sine(4800, 48_000))
    expect(out.length).toBeGreaterThanOrEqual(1598)
    expect(out.length).toBeLessThanOrEqual(1600)
  })
  it("gives the same samples whether the signal arrives whole or in odd chunks", () => {
    const x = sine(4410, 44_100)
    const whole = new LinearResampler(44_100, 16_000).process(x)
    const r = new LinearResampler(44_100, 16_000)
    const chunked = concat([x.subarray(0, 7), x.subarray(7, 1000), x.subarray(1000, 1001), x.subarray(1001, 3333), x.subarray(3333)].map(c => r.process(c)))
    expect(chunked.length).toBe(whole.length)
    for (let i = 0; i < whole.length; i++) expect(chunked[i]).toBeCloseTo(whole[i]!, 6)
  })
  it("upsamples too", () => {
    const out = new LinearResampler(8000, 16_000).process(Float32Array.from([0, 1, 0, 1]))
    expect(Array.from(out).slice(0, 5)).toEqual([0, 0.5, 1, 0.5, 0])
  })
})
