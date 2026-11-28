import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startCascade } from "../../cascade/start-cascade.js"
import { makeFakeStt, makeFakeTts } from "../../testing/fakes.js"
import type { VoiceEmit, VoiceSession } from "../../types.js"
import { createVoiceClient, type AudioCapture, type AudioPlayer } from "../client.js"
import { attachVoiceSocket } from "../server.js"
import { parseClientControl, parseServerMessage, type ServerMessage } from "../wire.js"
import { memorySocketPair } from "./memory-socket.js"

function fakeCapture(rate = 16_000) {
  let push: ((s: Float32Array, r: number) => void) | undefined
  let stopped = false
  const cap: AudioCapture & { frame(kind: "loud" | "quiet", ms: number): void; readonly stopped: boolean } = {
    async start(cb) {
      push = cb
    },
    stop() {
      stopped = true
    },
    frame(kind, ms) {
      const n = Math.floor((rate * ms) / 1000)
      push?.(Float32Array.from({ length: n }, (_, i) => (kind === "loud" ? 0.25 * Math.sin((2 * Math.PI * 440 * i) / rate) : 0)), rate)
    },
    get stopped() {
      return stopped
    },
  }
  return cap
}

function fakePlayer() {
  const log = { enqueued: [] as Array<{ samples: number; rate: number }>, flushes: 0, closed: false, queued: 0 }
  const player: AudioPlayer = {
    enqueue(pcm, rate) {
      log.enqueued.push({ samples: pcm.length, rate })
      log.queued += (pcm.length / rate) * 1000
    },
    flush() {
      log.flushes++
      log.queued = 0
    },
    queuedMs: () => log.queued,
    close() {
      log.closed = true
    },
  }
  return { player, log }
}

async function* words(...parts: string[]) {
  for (const p of parts) yield p
}

describe("wire parsing", () => {
  it("accepts only known messages", () => {
    expect(parseServerMessage('{"type":"complete"}')).toEqual({ type: "complete" })
    expect(parseServerMessage('{"type":"nope"}')).toBeUndefined()
    expect(parseServerMessage("not json")).toBeUndefined()
    expect(parseClientControl('{"type":"end"}')).toEqual({ type: "end" })
    expect(parseClientControl('{"type":"user"}')).toBeUndefined()
  })
})

describe("browser transport, end to end with fake providers", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function setup(captureRate = 16_000) {
    const { server, client: sock, wire, silence } = memorySocketPair()
    const capture = fakeCapture(captureRate)
    const { player, log } = fakePlayer()
    const messages: ServerMessage[] = []
    let ended = false
    let session: VoiceSession | undefined
    let playbackClock: { queuedMs(): number } | undefined
    const stt = makeFakeStt({ finals: ["bonjour"] })
    const tts = makeFakeTts()
    attachVoiceSocket(server, {
      ready: { sessionId: "s1" },
      report: () => ({ turns: 1 }),
      open: async ({ emit, playback }) => {
        playbackClock = playback
        session = await startCascade({
          emit,
          hooks: {},
          stt,
          tts,
          playback,
          vad: { silenceEndMs: 60 },
          brain: () => words("Voici une première phrase. ", "Et une seconde phrase. "),
        })
        return session
      },
    })
    const client = createVoiceClient({ socket: sock, capture, player, onMessage: m => messages.push(m), onEnd: () => (ended = true) })
    await vi.advanceTimersByTimeAsync(5)
    const speak = async () => {
      for (let t = 0; t < 200; t += 20) {
        await vi.advanceTimersByTimeAsync(20)
        capture.frame("loud", 20)
      }
      for (let t = 0; t < 160; t += 20) {
        await vi.advanceTimersByTimeAsync(20)
        capture.frame("quiet", 20)
      }
      await vi.advanceTimersByTimeAsync(60)
    }
    return { client, capture, log, messages, wire, dropClient: () => sock.close(), silenceServer: () => silence(),  stt, speak, isEnded: () => ended, clock: () => playbackClock!, getSession: () => session! }
  }

  it("runs a turn: ready, PCM up, transcripts and PCM down, complete", async () => {
    const t = await setup()
    await t.client.ready
    expect(t.messages[0]).toMatchObject({ type: "ready", inputRate: 16_000, outputRate: 24_000, sessionId: "s1" })
    await t.speak()
    await vi.advanceTimersByTimeAsync(2000)

    // Up: binary PCM16 frames, never base64 in JSON.
    const up = t.wire.toServer.filter((m): m is Uint8Array => typeof m !== "string")
    expect(up.length).toBeGreaterThan(10)
    expect(up.every(b => b.byteLength === 640)).toBe(true) // 20 ms of 16 kHz PCM16
    expect(t.wire.toServer.filter(m => typeof m === "string")).toEqual([])
    expect(t.stt.streams[0]!.pushed.every(f => f.sampleRate === 16_000)).toBe(true)

    // Down: text events plus binary 24 kHz audio into the player.
    const types = t.messages.map(m => m.type)
    expect(types).toContain("user")
    expect(types).toContain("assistant")
    expect(types).toContain("complete")
    expect(t.messages.find(m => m.type === "user" && m.final)).toMatchObject({ text: "bonjour" })
    expect(t.log.enqueued.length).toBeGreaterThan(0)
    expect(t.log.enqueued.every(e => e.rate === 24_000)).toBe(true)
    expect(t.wire.toClient.some(m => typeof m !== "string" && m.byteLength > 0)).toBe(true)
  })

  it("resamples a 48 kHz microphone down to the announced input rate", async () => {
    const t = await setup(48_000)
    await t.client.ready
    for (let i = 0; i < 5; i++) t.capture.frame("loud", 20)
    await vi.advanceTimersByTimeAsync(5)
    const bytes = t.wire.toServer.filter((m): m is Uint8Array => typeof m !== "string").reduce((n, b) => n + b.byteLength, 0)
    // 100 ms at 16 kHz PCM16 = 3200 bytes, within one sample of resampler lag.
    expect(bytes).toBeGreaterThanOrEqual(3190)
    expect(bytes).toBeLessThanOrEqual(3200)
  })

  it("keeps the server playback clock in step: busy while audio is queued, zero after interrupt", async () => {
    const t = await setup()
    await t.client.ready
    await t.speak()
    await vi.advanceTimersByTimeAsync(300)
    expect(t.clock().queuedMs()).toBeGreaterThan(0)
    t.client.interrupt()
    await vi.advanceTimersByTimeAsync(5)
    expect(t.clock().queuedMs()).toBe(0)
    expect(t.log.flushes).toBeGreaterThan(0)
    expect(t.log.queued).toBe(0)
    expect(t.wire.toServer).toContain('{"type":"interrupt"}')
  })

  it("flushes the player when the server reports a barge-in interrupt", async () => {
    const t = await setup()
    await t.client.ready
    await t.speak()
    await vi.advanceTimersByTimeAsync(100)
    const before = t.log.flushes
    expect(t.clock().queuedMs()).toBeGreaterThan(0)
    await t.getSession().interrupt() // the engine emits `interrupt` on the wire
    await vi.advanceTimersByTimeAsync(5)
    expect(t.messages.some(m => m.type === "interrupt")).toBe(true)
    expect(t.clock().queuedMs()).toBe(0)
    expect(t.log.flushes).toBeGreaterThan(before)
  })

  it("hangs up: end sends the control, the server answers closed with its report, everything stops", async () => {
    const t = await setup()
    await t.client.ready
    t.client.end()
    await vi.advanceTimersByTimeAsync(10)
    expect(t.wire.toServer).toContain('{"type":"end"}')
    const closed = t.wire.toClient.filter((m): m is string => typeof m === "string").map(s => JSON.parse(s)).find(m => m.type === "closed")
    expect(closed).toEqual({ type: "closed", report: { turns: 1 } })
    expect(t.capture.stopped).toBe(true)
    expect(t.log.closed).toBe(true)
    expect(t.isEnded()).toBe(true)
    t.client.end() // idempotent
  })

  it("closes the session on the server when the browser drops the socket without hanging up", async () => {
    const t = await setup()
    await t.client.ready
    const close = vi.spyOn(t.getSession(), "close")
    t.dropClient()
    await vi.advanceTimersByTimeAsync(5)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("gives up waiting for `closed` after the bound", async () => {
    const t = await setup()
    await t.client.ready
    // The server never answers: a dead peer.
    t.silenceServer()
    t.client.end()
    await vi.advanceTimersByTimeAsync(1999)
    expect(t.isEnded()).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    expect(t.isEnded()).toBe(true)
  })
})

describe("server edge cases", () => {
  it("sends an error and closes when the session cannot open", async () => {
    const { server, client: sock, wire } = memorySocketPair()
    attachVoiceSocket(server, { open: async () => Promise.reject(new Error("boom")) })
    const messages: ServerMessage[] = []
    createVoiceClient({ socket: sock, capture: fakeCapture(), player: fakePlayer().player, onMessage: m => messages.push(m) })
    await new Promise(r => setTimeout(r, 10))
    const texts = wire.toClient.filter((m): m is string => typeof m === "string").map(s => JSON.parse(s))
    expect(texts[0]).toEqual({ type: "error", message: "boom" })
    expect(texts[1]).toMatchObject({ type: "closed" })
  })

  it("carries an odd trailing byte to the next frame and ignores unknown controls", async () => {
    const { server, client } = memorySocketPair()
    const pushed: number[] = []
    const fakeSession = {
      engine: "cascade",
      capabilities: { serverVad: false, interruption: true, functionCalling: false, say: false, languages: [] },
      pushAudio: (f: { pcm16: ArrayBuffer }) => void pushed.push(f.pcm16.byteLength),
      commit: async () => undefined,
      interrupt: async () => undefined,
      close: async () => undefined,
    } as VoiceSession
    attachVoiceSocket(server, { open: async () => fakeSession })
    await new Promise(r => setTimeout(r, 5))
    client.send(new Uint8Array(5)) // 2 samples + 1 stray byte
    client.send(new Uint8Array(3)) // stray + 3 = 4 bytes = 2 samples
    client.send('{"type":"bogus"}')
    client.send("not json")
    client.send(new Uint8Array(0))
    await new Promise(r => setTimeout(r, 5))
    expect(pushed).toEqual([4, 4])
  })

  const fakeSession = (over: Partial<VoiceSession> = {}) =>
    ({
      engine: "cascade",
      capabilities: { serverVad: false, interruption: true, functionCalling: false, say: false, languages: [] },
      pushAudio: () => undefined,
      commit: async () => undefined,
      interrupt: async () => undefined,
      close: async () => undefined,
      ...over,
    }) as VoiceSession

  it("ends the call on a socket error instead of throwing", async () => {
    const { server, wire, serverError } = memorySocketPair()
    const close = vi.fn(async () => undefined)
    attachVoiceSocket(server, { open: async () => fakeSession({ close }) })
    await new Promise(r => setTimeout(r, 5))
    serverError(new Error("ECONNRESET"))
    await new Promise(r => setTimeout(r, 5))
    expect(close).toHaveBeenCalledTimes(1)
    expect(wire.toClient.some(m => typeof m === "string" && m.includes('"closed"'))).toBe(true)
  })

  it("makes a second end() wait for the same close and report", async () => {
    const { server, wire } = memorySocketPair()
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    const attached = attachVoiceSocket(server, { open: async () => fakeSession(), report: async () => (await gate, { ok: true }) })
    await new Promise(r => setTimeout(r, 5))
    const first = attached.end()
    let secondDone = false
    const second = attached.end().then(() => (secondDone = true))
    await new Promise(r => setTimeout(r, 5))
    expect(secondDone).toBe(false)
    release()
    await Promise.all([first, second])
    expect(wire.toClient.filter(m => typeof m === "string" && m.includes('"closed"'))).toHaveLength(1)
  })

  it("reports once, and does not send, audio at a rate other than the announced one", async () => {
    const { server, wire } = memorySocketPair()
    let emitRef: VoiceEmit | undefined
    attachVoiceSocket(server, { open: async ({ emit }) => ((emitRef = emit), fakeSession()) })
    await new Promise(r => setTimeout(r, 5))
    const bad = { pcm16: new Int16Array(100).buffer as ArrayBuffer, sampleRate: 16_000, sequenceNumber: 0 }
    emitRef!.audio(bad)
    emitRef!.audio(bad)
    emitRef!.audio({ ...bad, sampleRate: 24_000 })
    const binary = wire.toClient.filter(m => typeof m !== "string")
    const errors = wire.toClient.filter(m => typeof m === "string" && m.includes('"error"'))
    expect(binary).toHaveLength(1)
    expect(errors).toHaveLength(1)
  })
})
