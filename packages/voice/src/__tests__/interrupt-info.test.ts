import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startCascade } from "../cascade/start-cascade.js"
import { createPlaybackClock } from "../playback-clock.js"
import { frameMs, makeFakeStt, makeFakeTts } from "../testing/fakes.js"
import type { InterruptInfo, VoiceEmit, VoiceSession } from "../types.js"
import { loudFrame, quietFrame, SR } from "./cascade/pipeline-test-kit.js"

const SILENCE = 60
const FIRST = "Première phrase complète. "
const SECOND = "Deuxième phrase qui reste en cours. "

const frame = (kind: "loud" | "quiet", ms: number, seq = 0) => {
  const pcm = kind === "loud" ? loudFrame(ms) : quietFrame(ms)
  return { pcm16: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer, sampleRate: SR, sequenceNumber: seq }
}

async function speak(session: VoiceSession) {
  for (let t = 0; t < 200; t += 20) {
    await vi.advanceTimersByTimeAsync(20)
    await session.pushAudio(frame("loud", 20))
  }
  for (let t = 0; t < SILENCE + 100; t += 20) {
    await vi.advanceTimersByTimeAsync(20)
    await session.pushAudio(frame("quiet", 20))
  }
  await vi.advanceTimersByTimeAsync(50)
}

async function setup(withPlayback: boolean, continuous = false) {
  const clock = createPlaybackClock()
  const infos: Array<InterruptInfo | undefined> = []
  const emit: VoiceEmit = {
    audio: f => clock.sent(frameMs(f)),
    userTranscript: () => undefined,
    assistantTranscript: () => undefined,
    toolCallStart: () => undefined,
    toolCallEnd: () => undefined,
    interrupt: info => void infos.push(info),
    responseComplete: () => undefined,
    error: () => undefined,
  }
  const session = await startCascade({
    emit,
    hooks: {},
    stt: makeFakeStt(),
    tts: makeFakeTts({ slowAfterStreams: 1 }),
    vad: { silenceEndMs: SILENCE },
    ...(withPlayback ? { playback: clock } : {}),
    ...(continuous ? { ttsMode: "ws-continuous" as const } : {}),
    brain: async function* ({ signal }) {
      yield FIRST
      yield SECOND
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
    },
  })
  return { session, infos }
}

describe("interrupt info (TTS alignment)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("emit.interrupt carries the text the caller heard and the text it did not", async () => {
    const { session, infos } = await setup(true)
    await speak(session)
    await session.interrupt()
    expect(infos).toHaveLength(1)
    const info = infos[0]!
    expect(info.heardText + info.unheardText).toBe(FIRST + SECOND)
    expect(FIRST.startsWith(info.heardText)).toBe(true)
    expect(info.unheardText).toContain("Deuxième phrase")
    await session.close()
  })

  it("continuous TTS stream: heard + unheard is still the whole reply", async () => {
    const { session, infos } = await setup(true, true)
    await speak(session)
    await session.interrupt()
    expect(infos).toHaveLength(1)
    const info = infos[0]!
    expect(info.heardText + info.unheardText).toBe(FIRST + SECOND)
    expect(info.unheardText.length).toBeGreaterThan(0)
    await session.close()
  })

  it("without a playback view the played text is unknown: no info", async () => {
    const { session, infos } = await setup(false)
    await speak(session)
    await session.interrupt()
    expect(infos).toEqual([undefined])
    await session.close()
  })
})
