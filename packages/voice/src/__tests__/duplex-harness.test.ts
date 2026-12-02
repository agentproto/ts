import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createLogicalTurnEnd } from "../logical-turn-end.js"
import { pcmFrame } from "../testing/fakes.js"
import {
  compareDuplex,
  createDuplexSockets,
  runDuplexScenario,
  type DuplexRunResult,
  type DuplexScenario,
  type DuplexSockets,
} from "../testing/duplex.js"
import type {
  RealtimeDuplexCapabilities,
  RealtimeProvider,
  VoiceSession,
  VoiceStartOptions,
} from "../types.js"

// Fake vendor timings, all deterministic under fake timers.
const ENDPOINT_MS = 120 // vadTurns fake: server VAD ends user speech 120 ms after the last frame
const CANCEL_MS = 50 // vadTurns fake: server cancel round trip
const CHUNK_MS = 100 // assistant audio chunk cadence (both fakes)
const CHUNKS = 10 // scripted reply length
const MODEL_PAUSE_MS = 40 // full fake: the model replies 40 ms after the user pauses
const MODEL_CUT_MS = 30 // full fake: the model stops itself 30 ms after the interrupt
const LOGICAL_QUIET_MS = 250

const vadTurnsDuplex: RealtimeDuplexCapabilities = {
  duplexMode: "vadTurns",
  listensWhileSpeaking: false,
  userInterjectionsTakeTurn: false,
  modelInterjections: false,
  interruption: "server",
  serverCancel: true,
  turnEnd: "native",
  transcription: "native",
  contextInjection: false,
  tools: "none",
  languages: ["en"],
  audio: {
    input: [{ encoding: "audio/pcm", sampleRate: 16_000 }],
    output: [{ encoding: "audio/pcm", sampleRate: 24_000 }],
  },
  transport: ["websocket"],
  voices: { catalog: true, cloning: false },
  vad: "server",
}

const fullDuplex: RealtimeDuplexCapabilities = {
  duplexMode: "full",
  listensWhileSpeaking: true,
  userInterjectionsTakeTurn: false,
  modelInterjections: true,
  interruption: "inModel",
  serverCancel: false,
  turnEnd: "logical",
  transcription: "native",
  contextInjection: true,
  tools: "native",
  languages: ["en"],
  audio: {
    input: [{ encoding: "audio/pcm", sampleRate: 16_000 }],
    output: [{ encoding: "audio/pcm", sampleRate: 24_000 }],
  },
  transport: ["websocket", "webrtc"],
  voices: { catalog: true, cloning: true },
  vad: "model",
}

/** Socket-based fake: turn end is a native server event, scripted by the fake server over the fake socket. */
function makeVadTurnsProvider(sockets: DuplexSockets): RealtimeProvider {
  return {
    slug: "fake-vadturns",
    capabilities: {
      id: "fake-vadturns",
      serverVad: true,
      interruption: true,
      functionCalling: false,
      say: false,
      refreshTools: false,
      languages: ["en"],
      inputSampleRates: [16_000],
      outputSampleRate: 24_000,
      duplex: vadTurnsDuplex,
    },
    async start({ emit }: VoiceStartOptions): Promise<VoiceSession> {
      const sock = sockets.factory("wss://fake.vendor/realtime")
      let closed = false
      let replying = false
      let endpointTimer: ReturnType<typeof setTimeout> | undefined
      const timers: Array<ReturnType<typeof setTimeout>> = []
      sock.on("open", () => sock.send(JSON.stringify({ type: "session.start" })))
      sock.on("message", (data: string) => {
        const ev = JSON.parse(data) as { type: string }
        if (ev.type === "turn.end" && !replying && !closed) {
          replying = true
          emit.userTranscript("hello there", true)
          emit.assistantTranscript("chunk", false)
          emit.audio(pcmFrame(CHUNK_MS, 24_000, 0))
          for (let i = 1; i < CHUNKS; i++) {
            timers.push(
              setTimeout(() => {
                emit.assistantTranscript("chunk", false)
                emit.audio(pcmFrame(CHUNK_MS, 24_000, i))
              }, i * CHUNK_MS),
            )
          }
          timers.push(
            setTimeout(() => {
              if (!closed) emit.responseComplete()
            }, CHUNKS * CHUNK_MS + 50),
          )
        } else if (ev.type === "response.canceled" && !closed) {
          timers.forEach(clearTimeout)
          emit.interrupt()
        }
      })
      return {
        engine: "realtime",
        capabilities: {
          serverVad: true,
          interruption: true,
          functionCalling: false,
          say: false,
          languages: ["en"],
          duplex: vadTurnsDuplex,
        },
        pushAudio(frame) {
          if (closed) return
          sock.send(`audio:${frame.sequenceNumber}`)
          if (endpointTimer) clearTimeout(endpointTimer)
          // the fake server VAD: end of speech 120 ms after the last frame
          endpointTimer = setTimeout(() => {
            if (closed || replying) return
            sockets.send(JSON.stringify({ type: "turn.end", reason: "vad" }))
          }, ENDPOINT_MS)
        },
        async commit() {},
        async interrupt() {
          if (closed || !replying) return
          sock.send(JSON.stringify({ type: "response.cancel" }))
          timers.push(
            setTimeout(() => {
              if (!closed) sockets.send(JSON.stringify({ type: "response.canceled" }))
            }, CANCEL_MS),
          )
        },
        async close() {
          closed = true
          if (endpointTimer) clearTimeout(endpointTimer)
          timers.forEach(clearTimeout)
          sock.close()
        },
      }
    },
  }
}

/** Full-duplex fake: no socket, turn end is logical (`createLogicalTurnEnd`), the model cuts itself. */
function makeFullDuplexProvider(): RealtimeProvider {
  return {
    slug: "fake-full",
    capabilities: {
      id: "fake-full",
      serverVad: false,
      interruption: true,
      functionCalling: false,
      say: false,
      refreshTools: false,
      languages: ["en"],
      inputSampleRates: [16_000],
      outputSampleRate: 24_000,
      duplex: fullDuplex,
    },
    async start({ emit }: VoiceStartOptions): Promise<VoiceSession> {
      const handle = createLogicalTurnEnd({
        quietMs: LOGICAL_QUIET_MS,
        onTurnEnd: () => emit.responseComplete(),
      })
      let closed = false
      let replying = false
      let pauseTimer: ReturnType<typeof setTimeout> | undefined
      const timers: Array<ReturnType<typeof setTimeout>> = []
      const emitChunk = (i: number) => {
        emit.assistantTranscript("chunk", false)
        emit.audio(pcmFrame(CHUNK_MS, 24_000, i))
        handle.activity()
      }
      const startReply = () => {
        replying = true
        emitChunk(0)
        for (let i = 1; i < CHUNKS; i++) timers.push(setTimeout(() => emitChunk(i), i * CHUNK_MS))
      }
      return {
        engine: "realtime",
        capabilities: {
          serverVad: false,
          interruption: true,
          functionCalling: false,
          say: false,
          languages: ["en"],
          duplex: fullDuplex,
        },
        pushAudio() {
          if (closed || replying) return
          if (pauseTimer) clearTimeout(pauseTimer)
          pauseTimer = setTimeout(() => {
            if (!closed && !replying) startReply()
          }, MODEL_PAUSE_MS)
        },
        async commit() {},
        async interrupt() {
          if (closed || !replying) return
          timers.push(
            setTimeout(() => {
              if (closed) return
              timers.forEach(clearTimeout)
              handle.cancel()
              emit.interrupt()
            }, MODEL_CUT_MS),
          )
        },
        async close() {
          closed = true
          if (pauseTimer) clearTimeout(pauseTimer)
          timers.forEach(clearTimeout)
          handle.close()
        },
      }
    },
  }
}

async function run(provider: RealtimeProvider, scenario: DuplexScenario, sockets?: DuplexSockets) {
  const started = runDuplexScenario(provider, scenario, sockets ? { sockets } : {})
  await vi.advanceTimersByTimeAsync(2500)
  return started
}

describe("duplex comparison harness", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // User speech 0-300, the assistant is cut mid-reply at 1000.
  const bargeIn: DuplexScenario = {
    name: "user asks, assistant is cut mid-reply",
    steps: [
      { at: 0, type: "userAudio", ms: 300 },
      { at: 1000, type: "interrupt" },
    ],
    settleMs: 600,
  }

  it("vadTurns fake: native server turn end, server-cancelled interruption", async () => {
    const sockets = createDuplexSockets()
    const result = await run(makeVadTurnsProvider(sockets), bargeIn, sockets)
    // speech ends at 300, the server VAD ends it 120 ms after the last frame (280)
    expect(result.turnTakeLatencyMs).toBe(100)
    expect(result.interruptEmitted).toBe(true)
    expect(result.interruptReactionMs).toBe(50)
    expect(result.audioAfterInterrupt).toBe(0)
    // the interruption went through the socket: cancel up, canceled down
    const sent = sockets.sockets[0]!.sent.map(m => String(m))
    expect(sent.some(m => m.includes("response.cancel"))).toBe(true)
    expect(sent.filter(m => m.startsWith("audio:")).length).toBe(15)
  })

  it("full fake: model replies while listening, cuts itself, logical turn end cancelled", async () => {
    const result = await run(makeFullDuplexProvider(), bargeIn)
    expect(result.turnTakeLatencyMs).toBe(20)
    expect(result.interruptEmitted).toBe(true)
    expect(result.interruptReactionMs).toBe(30)
    expect(result.audioAfterInterrupt).toBe(0)
    // interrupted before the logical turn end could fire
    expect(result.events.some(e => e.kind === "responseComplete")).toBe(false)
  })

  it("compareDuplex replays the same scenario and shows the difference", async () => {
    const sockets = createDuplexSockets()
    const results = compareDuplex([makeVadTurnsProvider(sockets), makeFullDuplexProvider()], bargeIn, {
      sockets: { "fake-vadturns": sockets },
    })
    await vi.advanceTimersByTimeAsync(5000)
    const [vadTurns, full] = (await results) as [DuplexRunResult, DuplexRunResult]
    expect(vadTurns.provider).toBe("fake-vadturns")
    expect(full.provider).toBe("fake-full")
    expect(vadTurns.turnTakeLatencyMs).toBe(100)
    expect(full.turnTakeLatencyMs).toBe(20)
    expect(vadTurns.turnTakeLatencyMs! - full.turnTakeLatencyMs!).toBeGreaterThan(50)
    expect(vadTurns.interruptReactionMs).toBe(50)
    expect(full.interruptReactionMs).toBe(30)
    expect(vadTurns.interruptReactionMs! - full.interruptReactionMs!).toBeGreaterThan(10)
  })

  it("a serverEvent step drives the fake vendor side directly", async () => {
    const sockets = createDuplexSockets()
    const scenario: DuplexScenario = {
      name: "server-side turn end injected by the scenario",
      steps: [
        { at: 0, type: "userAudio", ms: 300 },
        { at: 350, type: "serverEvent", data: JSON.stringify({ type: "turn.end" }) },
      ],
    }
    const result = await run(makeVadTurnsProvider(sockets), scenario, sockets)
    expect(result.turnTakeLatencyMs).toBe(50)
    expect(result.interruptEmitted).toBe(false)
    expect(result.interruptReactionMs).toBeUndefined()
    expect(result.audioAfterInterrupt).toBeUndefined()
  })

  it("without an interruption the full fake ends its turn logically", async () => {
    const scenario: DuplexScenario = {
      name: "user asks, the reply runs to its end",
      steps: [{ at: 0, type: "userAudio", ms: 300 }],
      settleMs: 1300,
    }
    const result = await run(makeFullDuplexProvider(), scenario)
    expect(result.turnTakeLatencyMs).toBe(20)
    expect(result.interruptEmitted).toBe(false)
    // last chunk at 1220, quiet window 250 ms: the logical turn end fires at 1470
    const complete = result.events.find(e => e.kind === "responseComplete")
    expect(complete?.at).toBe(1470)
  })
})
