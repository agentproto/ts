import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { VOICE_DEFAULTS, makeVoiceRegistry, resolveVoiceSelection, type VoiceEmit, type VoiceSocket, type VoiceSocketFactory } from "@agentproto/voice"
import { compareDuplex, createDuplexSockets, makeFakeRealtime, sessionConformanceCases, type DuplexScenario } from "@agentproto/voice/testing"
import { createOpenAILiveProvider, makeOpenAILive, makeOpenAIRealtime, openaiLive, type OpenAILiveSession } from "../index.js"

const D = VOICE_DEFAULTS.providers.openai
const KEY = "test-key-not-a-secret"

/** A scripted socket: the test plays the server. */
function scriptedSocket() {
  const sent: Array<Record<string, unknown>> = []
  const urls: string[] = []
  const headers: Array<Record<string, string> | undefined> = []
  const cbs: { open: Array<() => void>; message: Array<(d: string) => void>; error: Array<(e: Error) => void>; close: Array<(c?: number) => void> } = { open: [], message: [], error: [], close: [] }
  const state = { closedWith: undefined as number | undefined, autoClosed: true }
  const factory: VoiceSocketFactory = (url, init) => {
    urls.push(url)
    headers.push(init?.headers)
    const sock: VoiceSocket = {
      send: d => {
        const o = JSON.parse(d as string) as Record<string, unknown>
        sent.push(o)
        if (o.type === "session.close" && state.autoClosed) queueMicrotask(() => server.say({ type: "session.closed", reason: "close_requested", usage: { seconds: 7 } }))
      },
      close: c => void (state.closedWith = c),
      on(event: string, cb: never) {
        ;(cbs as Record<string, unknown[]>)[event]!.push(cb)
      },
    }
    return sock
  }
  const server = {
    open: () => cbs.open.forEach(cb => cb()),
    say: (ev: unknown) => cbs.message.forEach(cb => cb(JSON.stringify(ev))),
    raw: (s: string) => cbs.message.forEach(cb => cb(s)),
    fail: (e: Error) => cbs.error.forEach(cb => cb(e)),
    drop: () => cbs.close.forEach(cb => cb(1006)),
  }
  const types = () => sent.map(s => s.type)
  return { factory, sent, urls, headers, server, state, types }
}

function spyEmit() {
  const ev: Array<[string, ...unknown[]]> = []
  const emit: VoiceEmit = {
    audio: f => ev.push(["audio", f.pcm16.byteLength, f.sampleRate, f.sequenceNumber]),
    userTranscript: (t, f) => ev.push(["user", t, f]),
    assistantTranscript: (t, f) => ev.push(["assistant", t, f]),
    toolCallStart: () => undefined,
    toolCallEnd: () => undefined,
    interrupt: () => ev.push(["interrupt"]),
    responseComplete: () => ev.push(["complete"]),
    error: e => ev.push(["error", e.message]),
  }
  return { ev, emit, names: () => ev.map(e => e[0]) }
}

const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString("base64")
const flush = () => vi.advanceTimersByTimeAsync(0)

describe("OpenAI Live provider", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  async function start(cfg: Parameters<typeof makeOpenAILive>[0] = {}, startOpts: { voiceId?: string } = {}) {
    const sock = scriptedSocket()
    const spy = spyEmit()
    const transcripts: unknown[] = []
    const session = await makeOpenAILive({ apiKey: KEY, socket: sock.factory, ...cfg }).start({
      emit: spy.emit,
      hooks: { getSystemPrompt: async () => "Be brief.", onTranscript: async t => void transcripts.push(t) },
      ...startOpts,
    })
    sock.server.open()
    return { sock, spy, session, transcripts }
  }

  it("declares what it maps and what it does not", () => {
    const c = makeOpenAILive().capabilities
    expect(c).toMatchObject({ id: "openai-live", serverVad: true, interruption: true, functionCalling: false, say: true, refreshTools: false, inputSampleRates: [24_000], outputSampleRate: 24_000 })
    expect(c.duplex).toEqual({
      duplexMode: "full",
      listensWhileSpeaking: true,
      userInterjectionsTakeTurn: false,
      modelInterjections: true,
      interruption: "inModel",
      serverCancel: false,
      turnEnd: "logical",
      transcription: "native",
      contextInjection: true,
      tools: "delegated",
      languages: [],
      audio: { input: [{ encoding: "audio/pcm", sampleRate: 24_000 }], output: [{ encoding: "audio/pcm", sampleRate: 24_000 }] },
      transport: ["websocket"],
      voices: { catalog: true, cloning: false },
      vad: "model",
    })
    expect(makeOpenAILive({ sampleRate: 16_000 }).capabilities.outputSampleRate).toBe(16_000)
    expect(makeOpenAILive({ sampleRate: 16_000 }).capabilities.duplex?.audio).toEqual({
      input: [{ encoding: "audio/pcm", sampleRate: 16_000 }],
      output: [{ encoding: "audio/pcm", sampleRate: 16_000 }],
    })
  })

  it("connects to /v1/live/sessions with a bearer key and no query, and starts the session from the defaults", async () => {
    const { sock } = await start()
    expect(sock.urls).toEqual(["wss://api.openai.com/v1/live/sessions"])
    expect(sock.headers[0]).toEqual({ Authorization: `Bearer ${KEY}` })
    expect(sock.sent).toEqual([
      {
        type: "session.start",
        session: {
          model: D.liveModel.value,
          instructions: "Be brief.",
          audio: { format: { type: "audio/pcm", rate: 24_000 }, output: { voice: D.liveVoice.value } },
          delegation: { type: "client" },
        },
      },
    ])
    expect(D.liveModel.value).toBe("gpt-live-1.1")
  })

  it("takes model, voice, rate and delegation from the config; a start voiceId wins", async () => {
    const delegation = { type: "responses", responses: { model: "some-model" } }
    const { sock } = await start({ modelId: "gpt-live-1", voiceId: "cedar", sampleRate: 16_000, delegation }, { voiceId: "marin" })
    const s = (sock.sent[0] as { session: Record<string, any> }).session
    expect(s.model).toBe("gpt-live-1")
    expect(s.audio).toEqual({ format: { type: "audio/pcm", rate: 16_000 }, output: { voice: "marin" } })
    expect(s.delegation).toEqual(delegation)
  })

  it("holds audio until session.started, then sends it as session.input_audio.append", async () => {
    const { sock, session } = await start()
    session.pushAudio({ pcm16: new Int16Array(240).buffer, sampleRate: 24_000, sequenceNumber: 0 })
    expect(sock.types()).toEqual(["session.start"])
    sock.server.say({ type: "session.started", session: { id: "x" } })
    expect(sock.types()).toEqual(["session.start", "session.input_audio.append"])
    expect(Buffer.from((sock.sent[1] as { audio: string }).audio, "base64").byteLength).toBe(480)
    session.pushAudio({ pcm16: new Int16Array(240).buffer, sampleRate: 24_000, sequenceNumber: 1 })
    expect(sock.types()).toHaveLength(3)
  })

  it("emits PCM16 audio at the session rate (even bytes only), with a monotonic sequence", async () => {
    const { sock, spy } = await start({ sampleRate: 16_000 })
    sock.server.say({ type: "session.started" })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(7) })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(4) })
    expect(spy.ev.filter(e => e[0] === "audio")).toEqual([["audio", 6, 16_000, 0], ["audio", 4, 16_000, 1]])
  })

  it("streams transcripts, finalizes both after a quiet turn, and completes once", async () => {
    const { sock, spy, transcripts } = await start({ turnQuietMs: 500 })
    sock.server.say({ type: "session.started" })
    sock.server.say({ type: "session.input_transcript.delta", delta: "Hello" })
    sock.server.say({ type: "session.input_transcript.delta", delta: ", what time" })
    sock.server.say({ type: "session.output_transcript.delta", delta: "It is" })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    sock.server.say({ type: "session.output_transcript.delta", delta: " noon." })
    expect(spy.ev.filter(e => e[0] !== "audio")).toEqual([
      ["user", "Hello", false],
      ["user", ", what time", false],
      // the user's utterance is final once the assistant starts to answer
      ["user", "Hello, what time", true],
      ["assistant", "It is", false],
      ["assistant", " noon.", false],
    ])
    await vi.advanceTimersByTimeAsync(499)
    expect(spy.names()).not.toContain("complete")
    await vi.advanceTimersByTimeAsync(2)
    expect(spy.ev.slice(-2)).toEqual([["assistant", "It is noon.", true], ["complete"]])
    await vi.advanceTimersByTimeAsync(5000)
    expect(spy.names().filter(n => n === "complete")).toHaveLength(1)
    expect(transcripts).toMatchObject([{ role: "user", text: "Hello, what time" }, { role: "assistant", text: "It is noon." }])
  })

  it("interrupt() reports the cut, drops what the model still says, and speaks again with the next user turn", async () => {
    const { sock, spy, session } = await start({ turnQuietMs: 500 })
    sock.server.say({ type: "session.started" })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    await session.interrupt()
    expect(spy.names()).toEqual(["audio", "interrupt"])
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    sock.server.say({ type: "session.output_transcript.delta", delta: "late" })
    expect(spy.names()).toEqual(["audio", "interrupt"])
    // no response.complete for a cut turn, even after the quiet period
    await vi.advanceTimersByTimeAsync(2000)
    expect(spy.names()).toEqual(["audio", "interrupt"])
    // the next user speech lifts the drop
    sock.server.say({ type: "session.input_transcript.delta", delta: "again" })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    expect(spy.names().filter(n => n === "audio")).toHaveLength(2)
    // an idle interrupt is silent
    const idle = await start()
    await idle.session.interrupt()
    expect(idle.spy.names()).toEqual([])
  })

  it("barge-in from the user's transcript is opt in", async () => {
    for (const on of [false, true]) {
      const { sock, spy } = await start({ interruptOnUserSpeech: on })
      sock.server.say({ type: "session.started" })
      sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
      sock.server.say({ type: "session.input_transcript.delta", delta: "wait" })
      expect(spy.names().includes("interrupt")).toBe(on)
    }
  })

  it("meters the vendor's cumulative seconds as increments, and finishes with session.closed", async () => {
    const { sock, session } = await start()
    sock.server.say({ type: "session.started" })
    sock.server.say({ type: "session.usage.updated", usage: { seconds: 3 } })
    sock.server.say({ type: "session.usage.updated", usage: { seconds: 5 } })
    sock.server.say({ type: "session.usage.updated", usage: { seconds: 4 } }) // never goes back
    expect(session.getUsage!()!.entries).toEqual([{ stage: "realtime", provider: "openai-live", model: "gpt-live-1.1", audioSeconds: 5 }])
    await session.close()
    expect(sock.types().at(-1)).toBe("session.close")
    expect(session.getUsage!()!.entries[0]!.audioSeconds).toBe(7)
    expect(sock.state.closedWith).toBe(1000)
    // sealed
    sock.server.say({ type: "session.usage.updated", usage: { seconds: 99 } })
    expect(session.getUsage!()!.entries[0]!.audioSeconds).toBe(7)
  })

  it("close() gives up waiting for session.closed after the timeout, and is idempotent", async () => {
    const sock = scriptedSocket()
    sock.state.autoClosed = false
    const session = await makeOpenAILive({ apiKey: KEY, socket: sock.factory, closeTimeoutMs: 100 }).start({ emit: spyEmit().emit, hooks: {} })
    sock.server.open()
    sock.server.say({ type: "session.started" })
    const closing = session.close()
    await vi.advanceTimersByTimeAsync(150)
    await closing
    expect(sock.state.closedWith).toBe(1000)
    await session.close()
    expect(sock.types().filter(t => t === "session.close")).toHaveLength(1)
  })

  it("say speaks a directive; injectContext adds silent context, or an instruction for a system note", async () => {
    const { sock, session } = await start()
    sock.server.say({ type: "session.started" })
    await session.say!("Tell them the agent is on the way.")
    await session.injectContext!("The customer just said their name is Sam.")
    await session.injectContext!("The assistant already greeted.", "assistant")
    await session.injectContext!("Keep answers under ten words.", "system")
    expect(sock.sent.slice(1)).toEqual([
      { type: "session.commentary.append", content: "Tell them the agent is on the way.", delegation_id: null },
      { type: "session.thinking.append", content: "The customer just said their name is Sam.", delegation_id: null },
      { type: "session.thinking.append", content: "The assistant already greeted.", delegation_id: null },
      { type: "session.instructions.append", content: "Keep answers under ten words.", delegation_id: null },
    ])
    // none of them asks for a response
    expect(sock.types()).not.toContain("response.create")
  })

  it("does not offer what the Live API does not map: pushText, refreshTools, tool calls", async () => {
    const { session } = await start()
    expect(session.pushText).toBeUndefined()
    expect(session.refreshTools).toBeUndefined()
    expect(session.capabilities.functionCalling).toBe(false)
    // what actually ran carries the same duplex descriptor
    expect(session.capabilities.duplex).toEqual(makeOpenAILive().capabilities.duplex)
  })

  it("muteInput and unmuteInput send the input-mute events, and nothing else", async () => {
    const { sock, session } = await start()
    sock.server.say({ type: "session.started" })
    const live = session as OpenAILiveSession
    await live.muteInput()
    await live.unmuteInput()
    expect(sock.sent.slice(1)).toEqual([{ type: "session.input_audio.mute" }, { type: "session.input_audio.unmute" }])
    // the mute is input-only: no response is requested, no other event rides along
    expect(sock.types()).not.toContain("response.create")
  })

  it("replays through the duplex comparison harness: measured turn-take and interrupt", async () => {
    const sockets = createDuplexSockets()
    const provider = makeOpenAILive({ apiKey: KEY, socket: sockets.factory, turnQuietMs: 200, closeTimeoutMs: 100 })
    const scenario: DuplexScenario = {
      name: "live takes the turn, then the host interrupts",
      steps: [
        { at: 0, type: "userAudio", ms: 600 },
        { at: 400, type: "serverEvent", data: JSON.stringify({ type: "session.started" }) },
        { at: 1000, type: "serverEvent", data: JSON.stringify({ type: "session.output_audio.delta", delta: b64(480) }) },
        { at: 1100, type: "interrupt" },
      ],
      settleMs: 300,
    }
    const run = compareDuplex([provider], scenario, { sockets: { "openai-live": sockets } })
    await vi.advanceTimersByTimeAsync(2500)
    const [result] = await run
    // scripted end of user speech at 600, first assistant output at 1000
    expect(result!.turnTakeLatencyMs).toBe(400)
    // the interrupt was reported and the model's output stopped after it (dropped locally)
    expect(result!.interruptEmitted).toBe(true)
    expect(result!.interruptReactionMs).toBe(0)
    expect(result!.audioAfterInterrupt).toBe(0)
  })

  it("surfaces vendor errors and bad frames, and ignores events outside the contract", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "session.started" })
    sock.server.say({ type: "error", error: { message: "bad event" } })
    sock.server.raw("not json")
    sock.server.say({ type: "response.event", event: { type: "x" } })
    sock.server.fail(new Error("socket reset"))
    expect(spy.ev.filter(e => e[0] === "error").map(e => e[1])).toEqual(["openai live: bad event", expect.any(String), "socket reset"])
    sock.server.drop()
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    expect(spy.names()).not.toContain("audio")
  })

  it("reads OPENAI_LIVE_API_KEY first, then OPENAI_API_KEY", async () => {
    const saved = { l: process.env.OPENAI_LIVE_API_KEY, o: process.env.OPENAI_API_KEY }
    try {
      process.env.OPENAI_API_KEY = "shared-key"
      delete process.env.OPENAI_LIVE_API_KEY
      for (const [live, want] of [[undefined, "shared-key"], ["live-key", "live-key"]] as const) {
        if (live) process.env.OPENAI_LIVE_API_KEY = live
        const sock = scriptedSocket()
        await makeOpenAILive({ socket: sock.factory }).start({ emit: spyEmit().emit, hooks: {} })
        expect(sock.headers[0]).toEqual({ Authorization: `Bearer ${want}` })
      }
    } finally {
      for (const [k, v] of [["OPENAI_LIVE_API_KEY", saved.l], ["OPENAI_API_KEY", saved.o]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it("refuses to start without a key, naming the variable", async () => {
    const saved = process.env.OPENAI_API_KEY
    const savedLive = process.env.OPENAI_LIVE_API_KEY
    delete process.env.OPENAI_API_KEY
    delete process.env.OPENAI_LIVE_API_KEY
    try {
      await expect(makeOpenAILive().start({ emit: spyEmit().emit, hooks: {} })).rejects.toThrow(/OPENAI_API_KEY/)
    } finally {
      if (saved !== undefined) process.env.OPENAI_API_KEY = saved
      if (savedLive !== undefined) process.env.OPENAI_LIVE_API_KEY = savedLive
    }
  })
})

describe("OpenAI Live provider declaration and selection", () => {
  it("is its own provider, with the canonical key variable and the shared one as alias", () => {
    const p = createOpenAILiveProvider()
    expect(p.slug).toBe("openai-live")
    expect(p.env).toEqual({ apiKey: "OPENAI_LIVE_API_KEY", aliases: ["OPENAI_API_KEY"] })
    expect(Object.keys(p.capabilities)).toEqual(["realtime"])
    expect(openaiLive.realtime!.capabilities.id).toBe("openai-live")
  })

  it("VOICE_PROVIDER=openai-live resolves to it, next to openai-realtime", async () => {
    const mods: Record<string, unknown> = await import("../index.js")
    const registry = makeVoiceRegistry({
      env: {},
      providers: [mods.default as never, mods.openaiLive as never],
    } as never)
    const live = await resolveVoiceSelection({ VOICE_PROVIDER: "openai-live" }, registry)
    expect(live).toMatchObject({ engine: "realtime", realtime: "openai-live" })
    expect((await registry.realtime("openai-live")).capabilities.id).toBe("openai-live")
    const rt = await resolveVoiceSelection({ VOICE_PROVIDER: "openai-realtime" }, registry)
    expect(rt).toMatchObject({ engine: "realtime", realtime: "openai" })
  })

  it("the registry loads it from this package by slug, not the default export", async () => {
    const mod = await import("../index.js")
    const registry = makeVoiceRegistry({ env: {}, importPackage: async () => mod } as never)
    expect((await registry.provider("openai-live"))!.slug).toBe("openai-live")
    expect((await registry.provider("openai"))!.slug).toBe("openai")
  })
})

describe("Realtime: turn detection, input transcription and injectContext", () => {
  async function start(cfg: Parameters<typeof makeOpenAIRealtime>[0] = {}, startOpts: Record<string, unknown> = {}) {
    const sock = scriptedSocket()
    const session = await makeOpenAIRealtime({ apiKey: KEY, socket: sock.factory, ...cfg }).start({ emit: spyEmit().emit, hooks: {}, ...startOpts })
    sock.server.open()
    const audio = (sock.sent[0] as { session: { audio: { input: Record<string, unknown> } } }).session.audio.input
    return { sock, session, audio }
  }

  it("keeps the defaults when nothing is configured", async () => {
    const { audio } = await start()
    expect(audio.turn_detection).toEqual({ type: "server_vad", threshold: 0.5, silence_duration_ms: 700 })
    expect(audio.transcription).toEqual({ model: "whisper-1" })
  })

  it("keeps the language from the start options as before", async () => {
    const { audio } = await start({}, { language: "fr" })
    expect(audio.transcription).toEqual({ model: "whisper-1", language: "fr" })
  })

  it("configures server_vad per field, the rest from the defaults", async () => {
    expect((await start({ turnDetection: { type: "server_vad", silenceMs: 1200 } })).audio.turn_detection).toEqual({ type: "server_vad", threshold: 0.5, silence_duration_ms: 1200 })
    expect((await start({ turnDetection: { type: "server_vad", threshold: 0.8 } })).audio.turn_detection).toEqual({ type: "server_vad", threshold: 0.8, silence_duration_ms: 700 })
  })

  it("configures semantic_vad with its eagerness and no silence settings", async () => {
    expect((await start({ turnDetection: { type: "semantic_vad", eagerness: "low", silenceMs: 5 } })).audio.turn_detection).toEqual({ type: "semantic_vad", eagerness: "low" })
    expect((await start({ turnDetection: { type: "semantic_vad" } })).audio.turn_detection).toEqual({ type: "semantic_vad" })
  })

  it("configures the input transcription model and language; the config language wins over the call's", async () => {
    const { audio } = await start({ inputTranscription: { model: "gpt-4o-transcribe", language: "en" } }, { language: "fr" })
    expect(audio.transcription).toEqual({ model: "gpt-4o-transcribe", language: "en" })
    expect((await start({ inputTranscription: { model: "gpt-4o-transcribe" } }, { language: "fr" })).audio.transcription).toEqual({ model: "gpt-4o-transcribe", language: "fr" })
  })

  it("lets one start call override the provider's configuration through `provider`", async () => {
    const { audio } = await start(
      { turnDetection: { type: "server_vad", silenceMs: 1200 } },
      { provider: { turnDetection: { type: "semantic_vad", eagerness: "high" }, inputTranscription: { model: "gpt-4o-mini-transcribe" } } },
    )
    expect(audio.turn_detection).toEqual({ type: "semantic_vad", eagerness: "high" })
    expect(audio.transcription).toEqual({ model: "gpt-4o-mini-transcribe" })
  })

  it("injectContext adds a conversation item and does not ask for a response", async () => {
    const { sock, session } = await start()
    const before = sock.sent.length
    await session.injectContext!("Sam is the caller.")
    await session.injectContext!("Hi Sam.", "assistant")
    await session.injectContext!("Be brief.", "system")
    expect(sock.sent.slice(before)).toEqual([
      { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "Sam is the caller." }] } },
      { type: "conversation.item.create", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi Sam." }] } },
      { type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text: "Be brief." }] } },
    ])
    expect(sock.types()).not.toContain("response.create")
    await session.close()
    await session.injectContext!("after close")
    expect(sock.sent.slice(before)).toHaveLength(3)
  })
})

describe("the fake realtime provider offers injectContext too", () => {
  it("records what was injected", async () => {
    const rt = makeFakeRealtime()
    const s = await rt.start({ emit: spyEmit().emit, hooks: {} })
    await s.injectContext!("note")
    expect(rt.sessions[0]!.injected).toEqual([{ text: "note", role: "user" }])
    expect(typeof sessionConformanceCases).toBe("function")
  })
})
