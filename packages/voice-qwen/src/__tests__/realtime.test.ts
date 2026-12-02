import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  makeVoiceRegistry,
  resolveVoiceSelection,
  type VoiceEmit,
  type VoiceSocket,
  type VoiceSocketFactory,
} from "@agentproto/voice"
import { compareDuplex, createDuplexSockets, type DuplexScenario } from "@agentproto/voice/testing"
import { createQwenProvider, makeQwenRealtime } from "../index.js"

const KEY = "test-key-not-a-secret"

/** A scripted socket: the test plays the server. */
function scriptedSocket() {
  const sent: Array<Record<string, unknown>> = []
  const urls: string[] = []
  const headers: Array<Record<string, string> | undefined> = []
  const cbs: { open: Array<() => void>; message: Array<(d: string) => void>; error: Array<(e: Error) => void>; close: Array<(c?: number) => void> } = { open: [], message: [], error: [], close: [] }
  const state = { closedWith: undefined as number | undefined }
  const factory: VoiceSocketFactory = (url, init) => {
    urls.push(url)
    headers.push(init?.headers)
    const sock: VoiceSocket = {
      send: d => void sent.push(JSON.parse(d as string) as Record<string, unknown>),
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
    toolCallStart: name => ev.push(["toolCallStart", name]),
    toolCallEnd: (name, result) => ev.push(["toolCallEnd", name, result]),
    interrupt: () => ev.push(["interrupt"]),
    responseComplete: () => ev.push(["complete"]),
    error: e => ev.push(["error", e.message]),
  }
  return { ev, emit, names: () => ev.map(e => e[0]) }
}

const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString("base64")

describe("Qwen Realtime provider", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  async function start(cfg: Parameters<typeof makeQwenRealtime>[0] = {}, startOpts: Record<string, unknown> = {}) {
    const sock = scriptedSocket()
    const spy = spyEmit()
    const transcripts: unknown[] = []
    const session = await makeQwenRealtime({ apiKey: KEY, socket: sock.factory, ...cfg }).start({
      emit: spy.emit,
      hooks: {
        getSystemPrompt: async () => "Be brief.",
        getTools: async () => [{ name: "getTime", description: "Current time", parameters: { type: "object", properties: {} } }],
        onTranscript: async t => void transcripts.push(t),
        onToolCall: async (name: string) => ({ ok: true, name }),
      },
      ...startOpts,
    })
    sock.server.open()
    return { sock, spy, session, transcripts }
  }

  it("declares what it maps, including the exact duplex descriptor", () => {
    const c = makeQwenRealtime().capabilities
    expect(c).toMatchObject({
      id: "qwen-realtime",
      serverVad: true,
      interruption: true,
      functionCalling: true,
      say: false,
      refreshTools: false,
      languages: ["de", "en", "es", "fr", "id", "it", "ja", "ko", "pt", "ru", "zh", "th", "vi", "ar"],
      inputSampleRates: [16_000],
      outputSampleRate: 24_000,
    })
    expect(c.duplex).toEqual({
      duplexMode: "vadTurns",
      listensWhileSpeaking: true,
      userInterjectionsTakeTurn: false,
      modelInterjections: false,
      interruption: "server",
      serverCancel: true,
      turnEnd: "native",
      transcription: "native",
      contextInjection: true,
      tools: "native",
      languages: ["de", "en", "es", "fr", "id", "it", "ja", "ko", "pt", "ru", "zh", "th", "vi", "ar"],
      audio: { input: [{ encoding: "audio/pcm", sampleRate: 16_000 }], output: [{ encoding: "audio/pcm", sampleRate: 24_000 }] },
      transport: ["websocket"],
      voices: { catalog: true, cloning: true },
      vad: "server",
    })
  })

  it("connects with a bearer key, on the legacy domain by default, and sends session.update at open", async () => {
    const { sock } = await start({}, { voiceId: "longanqian_v3.1" })
    expect(sock.urls).toEqual(["wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen-audio-3.1-realtime-flash"])
    expect(sock.headers[0]).toEqual({ Authorization: `Bearer ${KEY}` })
    expect(sock.sent).toEqual([
      {
        type: "session.update",
        session: {
          instructions: "Be brief.",
          voice: "longanqian_v3.1",
          turn_detection: { type: "smart_turn_v2" },
          input_audio_transcription: { model: "fun-asr" },
          tools: [{ type: "function", function: { name: "getTime", description: "Current time", parameters: { type: "object", properties: {} } } }],
        },
      },
    ])
  })

  it("builds the workspace URL from workspaceId and region, and wsBaseUrl overrides everything", async () => {
    const ws = await start({ workspaceId: "ws-test" })
    expect(ws.sock.urls).toEqual(["wss://ws-test.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen-audio-3.1-realtime-flash"])
    const region = await start({ workspaceId: "ws-test", region: "eu-central-1" })
    expect(region.sock.urls).toEqual(["wss://ws-test.eu-central-1.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen-audio-3.1-realtime-flash"])
    const base = await start({ wsBaseUrl: "wss://example.invalid" })
    expect(base.sock.urls).toEqual(["wss://example.invalid/api-ws/v1/realtime?model=qwen-audio-3.1-realtime-flash"])
  })

  it("omits the voice when none is configured (server default), maps turn detection and language", async () => {
    const none = await start()
    const s = (none.sock.sent[0] as { session: Record<string, unknown> }).session
    expect(s.voice).toBeUndefined()
    expect(s.turn_detection).toEqual({ type: "smart_turn_v2" })
    expect(s.input_audio_transcription).toEqual({ model: "fun-asr" })
    const vad = await start({ turnDetection: { type: "server_vad", threshold: 0.8, silenceMs: 1200 } }, { language: "fr" })
    const v = (vad.sock.sent[0] as { session: Record<string, unknown> }).session
    expect(v.turn_detection).toEqual({ type: "server_vad", threshold: 0.8, silence_duration_ms: 1200 })
    expect(v.input_audio_transcription).toEqual({ model: "fun-asr", language: "fr" })
    const ptt = await start({ turnDetection: null })
    const p = (ptt.sock.sent[0] as { session: Record<string, unknown> }).session
    expect(p.turn_detection).toBeNull()
  })

  it("pushAudio sends input_audio_buffer.append with base64 PCM16", async () => {
    const { sock, session } = await start()
    session.pushAudio({ pcm16: new Int16Array(240).buffer, sampleRate: 16_000, sequenceNumber: 0 })
    expect(sock.types()).toEqual(["session.update", "input_audio_buffer.append"])
    expect(Buffer.from((sock.sent[1] as { audio: string }).audio, "base64").byteLength).toBe(480)
  })

  it("emits response.audio.delta as PCM16 audio at 24 kHz, even bytes only", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "response.created" })
    sock.server.say({ type: "response.audio.delta", delta: b64(7) })
    sock.server.say({ type: "response.audio.delta", delta: b64(4) })
    expect(spy.ev.filter(e => e[0] === "audio")).toEqual([
      ["audio", 6, 24_000, 0],
      ["audio", 4, 24_000, 1],
    ])
  })

  it("response.done completed is the native turn end: final transcript then responseComplete", async () => {
    const { sock, spy, transcripts } = await start()
    sock.server.say({ type: "response.created" })
    sock.server.say({ type: "response.audio_transcript.delta", delta: "It is" })
    sock.server.say({ type: "response.audio_transcript.done", transcript: "It is noon." })
    sock.server.say({ type: "response.done", response: { status: "completed" } })
    expect(spy.ev.filter(e => e[0] !== "audio")).toEqual([
      ["assistant", "It is", false],
      ["assistant", "It is noon.", true],
      ["complete"],
    ])
    expect(transcripts).toEqual([{ role: "assistant", text: "It is noon.", finalizedAt: expect.any(Number) }])
    // one completion per turn, even on more audio afterwards
    sock.server.say({ type: "response.created" })
    sock.server.say({ type: "response.audio_transcript.done", transcript: "Bye." })
    sock.server.say({ type: "response.done", response: { status: "completed" } })
    expect(spy.names().filter(n => n === "complete")).toHaveLength(2)
  })

  it("barge-in: response.done cancelled (turn_detected) reports the interrupt", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "response.created" })
    sock.server.say({ type: "input_audio_buffer.speech_started", audio_start_ms: 1000, item_id: "item_1" })
    sock.server.say({ type: "response.done", response: { status: "cancelled", status_details: { reason: "turn_detected" } } })
    // speech_started alone is an internal note; only the server's cancel cuts the turn
    expect(spy.names()).toEqual(["interrupt"])
    // once per response, even if the server repeats the cancelled done
    sock.server.say({ type: "response.done", response: { status: "cancelled", status_details: { reason: "turn_detected" } } })
    expect(spy.names().filter(n => n === "interrupt")).toHaveLength(1)
  })

  it("interrupt() sends response.cancel; the interrupt is reported by the cancelled response.done", async () => {
    const { sock, spy, session } = await start()
    sock.server.say({ type: "response.created" })
    await session.interrupt()
    expect(sock.sent.slice(1)).toEqual([{ type: "response.cancel" }])
    expect(spy.names()).toEqual([])
    sock.server.say({ type: "response.done", response: { status: "cancelled", status_details: { reason: "client_cancelled" } } })
    expect(spy.names()).toEqual(["interrupt"])
  })

  it("injectContext adds a conversation item, mapped role by role, and asks for no response", async () => {
    const { sock, session } = await start()
    const before = sock.sent.length
    await session.injectContext!("Sam is the caller.")
    await session.injectContext!("Hi Sam.", "assistant")
    await session.injectContext!("Be brief.", "system")
    expect(sock.sent.slice(before)).toEqual([
      { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "Sam is the caller." }] } },
      { type: "conversation.item.create", item: { type: "message", role: "model", content: [{ type: "output_text", text: "Hi Sam." }] } },
      { type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text: "Be brief." }] } },
    ])
    expect(sock.types()).not.toContain("response.create")
    await session.close()
    await session.injectContext!("after close")
    expect(sock.sent.slice(before)).toHaveLength(3)
  })

  it("streams the user transcription from fun-asr, partial then final", async () => {
    const { sock, spy, transcripts } = await start()
    sock.server.say({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_1", content_index: 0, text: "Hello" })
    sock.server.say({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_1", content_index: 0, text: " there" })
    expect(spy.ev.filter(e => e[0] === "user")).toEqual([
      ["user", "Hello", false],
      ["user", " there", false],
    ])
    sock.server.say({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_1", content_index: 0, transcript: "Hello there" })
    expect(spy.ev.filter(e => e[0] === "user")).toEqual([
      ["user", "Hello", false],
      ["user", " there", false],
      ["user", "Hello there", true],
    ])
    expect(transcripts).toEqual([{ role: "user", text: "Hello there", finalizedAt: expect.any(Number) }])
  })

  it("commit() drives turns in push-to-talk only; auto modes are a no-op", async () => {
    const auto = await start()
    const before = auto.sock.sent.length
    await auto.session.commit()
    expect(auto.sock.sent.slice(before)).toEqual([])
    const ptt = await start({ turnDetection: null })
    await ptt.session.commit()
    expect(ptt.sock.sent.slice(1)).toEqual([{ type: "input_audio_buffer.commit" }, { type: "response.create" }])
  })

  it("dispatches a function call, sends the result back, and completes the turn only after it", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "response.created" })
    sock.server.say({
      type: "response.done",
      response: { status: "completed", output: [{ type: "function_call", call_id: "call_1", name: "getTime", arguments: "{}" }] },
    })
    await vi.advanceTimersByTimeAsync(0)
    // the tool-call-only response did not complete the assistant turn
    expect(spy.names()).toEqual(["toolCallStart", "toolCallEnd"])
    expect(sock.sent.slice(1)).toEqual([
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ ok: true, name: "getTime" }) } },
      { type: "response.create" },
    ])
    sock.server.say({ type: "response.created" })
    sock.server.say({ type: "response.audio_transcript.done", transcript: "It is noon." })
    sock.server.say({ type: "response.done", response: { status: "completed" } })
    expect(spy.names().filter(n => n === "complete")).toHaveLength(1)
    // a repeated function_call output for the same call_id is dispatched once
    const before = sock.sent.length
    const toolCallsBefore = spy.names().filter(n => n === "toolCallStart").length
    sock.server.say({
      type: "response.done",
      response: { status: "completed", output: [{ type: "function_call", call_id: "call_1", name: "getTime", arguments: "{}" }] },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(sock.sent.slice(before)).toEqual([])
    expect(spy.names().filter(n => n === "toolCallStart")).toHaveLength(toolCallsBefore)
  })

  it("getUsage reports wall seconds only (no usage event is documented for this API)", async () => {
    const { session } = await start()
    const usage = session.getUsage!()!
    expect(usage.engine).toBe("realtime")
    expect(usage.entries).toEqual([])
    expect(usage.wallSeconds).toBeGreaterThanOrEqual(0)
  })

  it("close() closes the socket and seals the meter; nothing is sent after", async () => {
    const { sock, session, spy } = await start()
    await session.close()
    expect(sock.state.closedWith).toBe(1000)
    sock.server.say({ type: "response.audio.delta", delta: b64(480) })
    sock.server.fail(new Error("socket reset"))
    expect(spy.names()).toEqual([])
    await session.close()
    expect(sock.state.closedWith).toBe(1000)
  })

  it("surfaces vendor errors and bad frames, and ignores events outside the contract", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "session.created", session: { id: "x" } })
    sock.server.say({ type: "error", error: { type: "invalid_request", code: "bad", message: "bad event" } })
    sock.server.raw("not json")
    sock.server.say({ type: "conversation.item.ambient_audio_transcription.delta", item_id: "i", text: "mm-hmm" })
    sock.server.say({ type: "conversation.item.input_audio_transcription.failed", item_id: "i" })
    sock.server.fail(new Error("socket reset"))
    expect(spy.ev.filter(e => e[0] === "error").map(e => e[1])).toEqual(["qwen realtime: bad event", expect.any(String), "socket reset"])
    sock.server.drop()
    sock.server.say({ type: "response.audio.delta", delta: b64(480) })
    expect(spy.names()).not.toContain("audio")
  })

  it("replays through the duplex comparison harness: measured turn-take and interrupt", async () => {
    const sockets = createDuplexSockets()
    const provider = makeQwenRealtime({ apiKey: KEY, socket: sockets.factory })
    const scenario: DuplexScenario = {
      name: "qwen takes the turn, then the host interrupts",
      steps: [
        { at: 0, type: "userAudio", ms: 600 },
        { at: 400, type: "serverEvent", data: JSON.stringify({ type: "session.created", session: { id: "x" } }) },
        { at: 1000, type: "serverEvent", data: JSON.stringify({ type: "response.created" }) },
        { at: 1000, type: "serverEvent", data: JSON.stringify({ type: "response.audio.delta", delta: b64(480) }) },
        { at: 1100, type: "interrupt" },
        { at: 1150, type: "serverEvent", data: JSON.stringify({ type: "response.done", response: { status: "cancelled", status_details: { reason: "turn_detected" } } }) },
      ],
      settleMs: 300,
    }
    const run = compareDuplex([provider], scenario, { sockets: { qwen: sockets } })
    await vi.advanceTimersByTimeAsync(2500)
    const [result] = await run
    // scripted end of user speech at 600, first assistant output at 1000
    expect(result!.turnTakeLatencyMs).toBe(400)
    // the server confirmed the cancel at 1150, 50 ms after the trigger
    expect(result!.interruptEmitted).toBe(true)
    expect(result!.interruptReactionMs).toBe(50)
    expect(result!.audioAfterInterrupt).toBe(0)
    // the mic audio went up as input_audio_buffer.append frames
    const appended = sockets.sockets[0]!.sent.filter(s => (JSON.parse(s as string) as { type?: string }).type === "input_audio_buffer.append")
    expect(appended.length).toBeGreaterThan(0)
  })

  it("reads QWEN_API_KEY first, then DASHSCOPE_API_KEY", async () => {
    const saved = { q: process.env.QWEN_API_KEY, d: process.env.DASHSCOPE_API_KEY }
    try {
      delete process.env.QWEN_API_KEY
      process.env.DASHSCOPE_API_KEY = "dashscope-key"
      const dashscope = scriptedSocket()
      await makeQwenRealtime({ socket: dashscope.factory }).start({ emit: spyEmit().emit, hooks: {} })
      expect(dashscope.headers[0]).toEqual({ Authorization: "Bearer dashscope-key" })
      process.env.QWEN_API_KEY = "qwen-key"
      const qwen = scriptedSocket()
      await makeQwenRealtime({ socket: qwen.factory }).start({ emit: spyEmit().emit, hooks: {} })
      expect(qwen.headers[0]).toEqual({ Authorization: "Bearer qwen-key" })
    } finally {
      for (const [k, v] of [["QWEN_API_KEY", saved.q], ["DASHSCOPE_API_KEY", saved.d]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it("refuses to start without a key, naming the variable", async () => {
    const saved = { q: process.env.QWEN_API_KEY, d: process.env.DASHSCOPE_API_KEY }
    delete process.env.QWEN_API_KEY
    delete process.env.DASHSCOPE_API_KEY
    try {
      await expect(makeQwenRealtime().start({ emit: spyEmit().emit, hooks: {} })).rejects.toThrow(/QWEN_API_KEY/)
    } finally {
      if (saved.q !== undefined) process.env.QWEN_API_KEY = saved.q
      if (saved.d !== undefined) process.env.DASHSCOPE_API_KEY = saved.d
    }
  })
})

describe("Qwen provider declaration and selection", () => {
  it("is the qwen provider, with the canonical key variable and the DashScope alias", () => {
    const p = createQwenProvider()
    expect(p.slug).toBe("qwen")
    expect(p.env).toEqual({ apiKey: "QWEN_API_KEY", aliases: ["DASHSCOPE_API_KEY"] })
    expect(Object.keys(p.capabilities)).toEqual(["realtime"])
    expect(p.realtime!.capabilities.id).toBe("qwen-realtime")
    expect(p.realtime!.capabilities.duplex).toEqual(makeQwenRealtime().capabilities.duplex)
  })

  it("VOICE_PROVIDER=qwen-realtime resolves to it and the session carries the same duplex descriptor", async () => {
    const registry = makeVoiceRegistry({ env: {}, providers: [createQwenProvider({ apiKey: KEY }) as never] } as never)
    const sel = await resolveVoiceSelection({ VOICE_PROVIDER: "qwen-realtime" }, registry)
    expect(sel).toMatchObject({ engine: "realtime", realtime: "qwen-realtime" })
    const provider = await registry.realtime("qwen-realtime")
    expect(provider.capabilities.id).toBe("qwen-realtime")
    const session = await provider.start({ emit: spyEmit().emit, hooks: {} })
    // what actually ran carries the same duplex descriptor object
    expect(session.capabilities.duplex).toEqual(provider.capabilities.duplex)
    expect(session.capabilities.duplex).toBe(provider.capabilities.duplex)
    await session.close()
  })
})
