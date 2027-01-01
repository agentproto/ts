import { describe, expect, it } from "vitest"
import { durationSecondsForPcm16, extensionForAudioMime, isRawPcm, normalizeAudioMime } from "../audio-container.js"

describe("audio containers", () => {
  it("names the file extension of every container a provider may return", () => {
    expect(extensionForAudioMime("audio/wav")).toBe("wav")
    expect(extensionForAudioMime("audio/mpeg")).toBe("mp3")
    expect(extensionForAudioMime("audio/ogg")).toBe("ogg")
    expect(extensionForAudioMime("audio/mp4")).toBe("m4a")
    expect(extensionForAudioMime("audio/opus")).toBe("opus")
    expect(extensionForAudioMime("audio/flac")).toBe("flac")
    // Case and parameters do not change the container.
    expect(extensionForAudioMime("Audio/MPEG; charset=binary")).toBe("mp3")
  })

  it("refuses to name a container it does not know", () => {
    expect(extensionForAudioMime("audio/pcm")).toBeUndefined()
    expect(extensionForAudioMime("application/octet-stream")).toBeUndefined()
    expect(extensionForAudioMime("")).toBeUndefined()
  })

  it("normalizes a mime type to its bare container", () => {
    expect(normalizeAudioMime(" Audio/Wav ; rate=24000")).toBe("audio/wav")
  })

  it("recognizes raw PCM, with or without the x- prefix", () => {
    expect(isRawPcm("audio/pcm")).toBe(true)
    expect(isRawPcm("audio/x-pcm")).toBe(true)
    expect(isRawPcm("audio/pcm; rate=16000")).toBe(true)
    expect(isRawPcm("audio/wav")).toBe(false)
  })

  it("computes playback length from PCM16 mono bytes", () => {
    expect(durationSecondsForPcm16(24_000 * 2, 24_000)).toBe(1)
    expect(durationSecondsForPcm16(48_000 * 2, 24_000)).toBe(2)
    expect(durationSecondsForPcm16(0, 24_000)).toBe(0)
    // A rate of zero cannot describe playback: no invented duration.
    expect(durationSecondsForPcm16(1_000, 0)).toBe(0)
  })
})
