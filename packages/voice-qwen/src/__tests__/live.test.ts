import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  makeVoiceRegistry,
  resolveVoiceSelection,
  type VoiceEmit,
  type VoiceSocket,
  type VoiceSocketFactory,
} from "@agentproto/voice"
import { compareDuplex, createDuplexSockets, type DuplexScenario } from "@agentproto/voice/testing"
import { createQwenLiveProvider, createQwenProvider, makeQwenLive, qwenLive, type QwenLiveSession } from "../index.js"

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
    toolCallStart: name => ev.push(["toolCallStart", name]),
    toolCallEnd: (name, result) => ev.push(["toolCallEnd", name, result]),
    interrupt: () => ev.push(["interrupt"]),
    responseComplete: () => ev.push(["complete"]),
    error: e => ev.push(["error", e.message]),
  }
  return { ev, emit, names: () => ev.map(e => e[0]) }
}

const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString("base64")
const flush = () => vi.advanceTimersByTimeAsync(0)

describe("Qwen Live provider", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  async function start(cfg: Parameters<typeof makeQwenLive>[0] = {}, startOpts: { voiceId?: string } = {}) {
    const sock = scriptedSocket()
    const spy = spyEmit()
    const transcripts: unknown[] = []
    const session = await makeQwenLive({ apiKey: KEY, socket: sock.factory, ...cfg }).start({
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
    const c = makeQwenLive().capabilities
    expect(c).toMatchObject({
      id: "qwen-live",
      serverVad: true,
      interruption: true,
      functionCalling: true,
      say: true,
      refreshTools: false,
      languages: [],
      inputSampleRates: [16_000],
      outputSampleRate: 24_000,
    })
    expect(c.duplex).toEqual({
      duplexMode: "full",
      listensWhileSpeaking: true,
      userInterjectionsTakeTurn: false,
      modelInterjections: false,
      interruption: "inModel",
      serverCancel: false,
      turnEnd: "logical",
      transcription: "native",
      contextInjection: true,
      tools: "delegated",
      languages: [],
      audio: { input: [{ encoding: "audio/pcm", sampleRate: 16_000 }], output: [{ encoding: "audio/pcm", sampleRate: 24_000 }] },
      transport: ["websocket"],
      voices: { catalog: true, cloning: false },
      vad: "model",
    })
  })

  it("connects with a bearer key, on the QwenCloud domain by default, and sends session.update at open", async () => {
    const { sock } = await start()
    expect(sock.urls).toEqual(["wss://ap-southeast-1.maas.qwencloudapi.com/api-ws/v1/live?model=qwen-audio-3.1-live"])
    expect(sock.headers[0]).toEqual({ Authorization: `Bearer ${KEY}` })
    expect(sock.sent).toEqual([
      {
        type: "session.update",
        session: {
          model: "qwen-audio-3.1-realtime-flash",
          instructions: "Be brief.",
          voice: "yunshu",
          turn_detection: { type: "duplex" },
          delegation: { type: "client" },
          tools: [{ type: "function", function: { name: "getTime", description: "Current time", parameters: { type: "object", properties: {} } } }],
          input_audio_format: "pcm",
          output_audio_format: "pcm",
        },
      },
    ])
  })

  it("builds the workspace URL from workspaceId and region, and wsBaseUrl overrides everything", async () => {
    const ws = await start({ workspaceId: "ws-test" })
    expect(ws.sock.urls).toEqual(["wss://ws-test.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live"])
    const region = await start({ workspaceId: "ws-test", region: "eu-central-1" })
    expect(region.sock.urls).toEqual(["wss://ws-test.eu-central-1.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live"])
    const base = await start({ wsBaseUrl: "wss://example.invalid" })
    expect(base.sock.urls).toEqual(["wss://example.invalid/api-ws/v1/live?model=qwen-audio-3.1-live"])
  })

  it("takes the foreground model, voice, turn detection and delegation from the config; a start voiceId wins", async () => {
    const delegation = { type: "responses", responses: { model: "some-model" } }
    const { sock } = await start({ foregroundModel: "qwen-audio-4.0-realtime-preview", voiceId: "xiaoman", turnDetection: "server_vad", delegation }, { voiceId: "wanfeng" })
    const s = (sock.sent[0] as { session: Record<string, unknown> }).session
    expect(s.model).toBe("qwen-audio-4.0-realtime-preview")
    expect(s.voice).toBe("wanfeng")
    expect(s.turn_detection).toEqual({ type: "server_vad" })
    expect(s.delegation).toEqual(delegation)
    // without a start voiceId, the config's voice applies
    const cfg = await start({ voiceId: "xiaoman" })
    expect((cfg.sock.sent[0] as { session: Record<string, unknown> }).session.voice).toBe("xiaoman")
  })

  it("omits the tools when the host has none", async () => {
    const sock = scriptedSocket()
    await makeQwenLive({ apiKey: KEY, socket: sock.factory }).start({ emit: spyEmit().emit, hooks: {} })
    sock.server.open()
    expect((sock.sent[0] as { session: Record<string, unknown> }).session.tools).toBeUndefined()
  })

  it("pushAudio sends session.input_audio.append with base64 PCM16; commit() is a no-op", async () => {
    const { sock, session } = await start()
    session.pushAudio({ pcm16: new Int16Array(240).buffer, sampleRate: 16_000, sequenceNumber: 0 })
    await session.commit()
    expect(sock.types()).toEqual(["session.update", "session.input_audio.append"])
    expect(Buffer.from((sock.sent[1] as { audio: string }).audio, "base64").byteLength).toBe(480)
  })

  it("emits session.output_audio.delta as PCM16 audio at 24 kHz, even bytes only", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "session.output_audio.delta", delta: b64(7) })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(4) })
    expect(spy.ev.filter(e => e[0] === "audio")).toEqual([
      ["audio", 6, 24_000, 0],
      ["audio", 4, 24_000, 1],
    ])
  })

  it("streams transcripts, finalizes both after a quiet turn, and completes once", async () => {
    const { sock, spy, transcripts } = await start({ turnQuietMs: 500 })
    sock.server.say({ type: "session.input_transcript.delta", delta: "Hello", start_ms: 0, end_ms: 300 })
    sock.server.say({ type: "session.input_transcript.delta", delta: ", what time", start_ms: 300, end_ms: 700 })
    sock.server.say({ type: "session.output_transcript.delta", delta: "It is", start_ms: 0, end_ms: 200 })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    sock.server.say({ type: "session.output_transcript.delta", delta: " noon.", start_ms: 200, end_ms: 400 })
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
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    await session.interrupt()
    expect(spy.names()).toEqual(["audio", "interrupt"])
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    sock.server.say({ type: "session.output_transcript.delta", delta: "late" })
    expect(spy.names()).toEqual(["audio", "interrupt"])
    // no responseComplete for a cut turn, even after the quiet period
    await vi.advanceTimersByTimeAsync(2000)
    expect(spy.names()).toEqual(["audio", "interrupt"])
    // the next user speech lifts the drop
    sock.server.say({ type: "session.input_transcript.delta", delta: "again" })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    expect(spy.names().filter(n => n === "audio")).toHaveLength(2)
    // an idle interrupt is silent and does not suppress the next reply
    const idle = await start({ turnQuietMs: 500 })
    await idle.session.interrupt()
    expect(idle.spy.names()).toEqual([])
    idle.sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    expect(idle.spy.names()).toEqual(["audio"])
    await vi.advanceTimersByTimeAsync(600)
    expect(idle.spy.names()).toEqual(["audio", "assistant", "complete"])
  })

  it("interrupt() keeps dropping while the model is still speaking, past the first quiet window", async () => {
    const { sock, spy, session } = await start({ turnQuietMs: 500 })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    await session.interrupt()
    expect(spy.names()).toEqual(["audio", "interrupt"])
    // dropped output re-arms the window: 400 ms in, more output still arrives dropped
    sock.server.say({ type: "session.output_transcript.delta", delta: "still" })
    await vi.advanceTimersByTimeAsync(400)
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    await vi.advanceTimersByTimeAsync(400)
    // t=800: the first window (500 ms) has passed but the re-armed one has not
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    expect(spy.names()).toEqual(["audio", "interrupt"])
    // after genuine silence the drop lifts and the model speaks again
    await vi.advanceTimersByTimeAsync(600)
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    expect(spy.names().filter(n => n === "audio")).toHaveLength(2)
    // the cut turn never completed
    expect(spy.names()).not.toContain("complete")
  })

  it("muteInput and unmuteInput send the input-mute events, and nothing else", async () => {
    const { sock, session } = await start()
    const live = session as QwenLiveSession
    await live.muteInput()
    await live.unmuteInput()
    expect(sock.sent.slice(1)).toEqual([{ type: "session.input_audio.mute" }, { type: "session.input_audio.unmute" }])
    expect(sock.types()).not.toContain("response.create")
  })

  it("say speaks a directive; injectContext adds a message item, or an instruction for a system note", async () => {
    const { sock, session } = await start()
    await session.say!("Tell them the agent is on the way.")
    await session.injectContext!("The customer just said their name is Sam.")
    await session.injectContext!("The assistant already greeted.", "assistant")
    await session.injectContext!("Keep answers under ten words.", "system")
    expect(sock.sent.slice(1)).toEqual([
      { type: "session.commentary.append", content: "Tell them the agent is on the way.", delegation_id: null },
      { type: "session.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "The customer just said their name is Sam." }] } },
      { type: "session.item.create", item: { type: "message", role: "assistant", content: [{ type: "input_text", text: "The assistant already greeted." }] } },
      { type: "session.instruction.append", content: "Keep answers under ten words.", delegation_id: null },
    ])
    // none of them asks for a response
    expect(sock.types()).not.toContain("response.create")
  })

  it("dispatches a frontend function call from session.event and sends the result back as an item", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "session.event", event: { type: "function_call", item: { type: "function_call", call_id: "call_1", name: "getTime", arguments: "{}" } } })
    await flush()
    expect(spy.names()).toEqual(["toolCallStart", "toolCallEnd"])
    expect(sock.sent.slice(1)).toEqual([
      { type: "session.item.create", item: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ ok: true, name: "getTime" }) } },
    ])
    // the foreground model owns the turn flow: nothing asks it to resume
    expect(sock.types()).not.toContain("response.create")
    // a repeated function call for the same call_id is dispatched once
    const before = sock.sent.length
    sock.server.say({ type: "session.event", event: { type: "function_call", item: { type: "function_call", call_id: "call_1", name: "getTime", arguments: "{}" } } })
    await flush()
    expect(sock.sent.slice(before)).toEqual([])
    expect(spy.names().filter(n => n === "toolCallStart")).toHaveLength(1)
  })

  it("reports bad function arguments without a tool run", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "session.event", event: { type: "function_call", item: { type: "function_call", call_id: "call_2", name: "getTime", arguments: "not json" } } })
    await flush()
    expect(spy.names()).toEqual(["toolCallEnd"])
    expect(sock.sent.slice(1)).toEqual([
      { type: "session.item.create", item: { type: "function_call_output", call_id: "call_2", output: JSON.stringify({ error: "bad_arguments" }) } },
    ])
  })

  it("meters the vendor's cumulative seconds as increments, and finishes with session.closed", async () => {
    const { sock, session } = await start()
    sock.server.say({ type: "session.usage.updated", usage: { seconds: 3 } })
    sock.server.say({ type: "session.usage.updated", usage: { seconds: 5 } })
    sock.server.say({ type: "session.usage.updated", usage: { seconds: 4 } }) // never goes back
    expect(session.getUsage!()!.entries).toEqual([{ stage: "realtime", provider: "qwen-live", model: "qwen-audio-3.1-realtime-flash", audioSeconds: 5 }])
    await session.close()
    expect(sock.types().at(-1)).toBe("session.close")
    expect((sock.sent.at(-1) as { event_id: string }).event_id).toMatch(/^qwen-live-close-/)
    expect(session.getUsage!()!.entries[0]!.audioSeconds).toBe(7)
    expect(sock.state.closedWith).toBe(1000)
    // sealed
    sock.server.say({ type: "session.usage.updated", usage: { seconds: 99 } })
    expect(session.getUsage!()!.entries[0]!.audioSeconds).toBe(7)
  })

  it("close() gives up waiting for session.closed after the timeout, and is idempotent", async () => {
    const sock = scriptedSocket()
    sock.state.autoClosed = false
    const session = await makeQwenLive({ apiKey: KEY, socket: sock.factory, closeTimeoutMs: 100 }).start({ emit: spyEmit().emit, hooks: {} })
    sock.server.open()
    const closing = session.close()
    await vi.advanceTimersByTimeAsync(150)
    await closing
    expect(sock.state.closedWith).toBe(1000)
    await session.close()
    expect(sock.types().filter(t => t === "session.close")).toHaveLength(1)
  })

  it("close() stops the turn end; nothing is sent or emitted after it", async () => {
    const { sock, spy, session } = await start()
    await session.close()
    expect(sock.types()).toEqual(["session.update", "session.close"])
    const before = sock.sent.length
    await session.say!("late")
    await session.injectContext!("late")
    await session.interrupt()
    session.pushAudio({ pcm16: new Int16Array(240).buffer, sampleRate: 16_000, sequenceNumber: 0 })
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    sock.server.fail(new Error("socket reset"))
    expect(sock.sent.slice(before)).toEqual([])
    expect(spy.names()).toEqual([])
  })

  it("surfaces vendor errors and bad frames, and ignores events outside the contract", async () => {
    const { sock, spy } = await start()
    sock.server.say({ type: "session.created", session: { id: "x", voice: "yunshu" } })
    sock.server.say({ type: "error", error: { type: "invalid_request", code: "bad", message: "bad event" } })
    sock.server.raw("not json")
    sock.server.say({ type: "session.commentary.appended" })
    sock.server.say({ type: "response.event", event: { type: "response.completed", response: { id: "r" } } })
    sock.server.say({ type: "session.delegation.created", delegation_id: "d_1" })
    sock.server.fail(new Error("socket reset"))
    expect(spy.ev.filter(e => e[0] === "error").map(e => e[1])).toEqual(["qwen live: bad event", expect.any(String), "socket reset"])
    sock.server.drop()
    sock.server.say({ type: "session.output_audio.delta", delta: b64(480) })
    expect(spy.names()).not.toContain("audio")
  })

  it("replays through the duplex comparison harness: measured turn-take and interrupt", async () => {
    const sockets = createDuplexSockets()
    const provider = makeQwenLive({ apiKey: KEY, socket: sockets.factory, turnQuietMs: 200, closeTimeoutMs: 100 })
    const scenario: DuplexScenario = {
      name: "qwen live takes the turn, then the host interrupts",
      steps: [
        { at: 0, type: "userAudio", ms: 600 },
        { at: 400, type: "serverEvent", data: JSON.stringify({ type: "session.created", session: { id: "x" } }) },
        { at: 1000, type: "serverEvent", data: JSON.stringify({ type: "session.output_audio.delta", delta: b64(480) }) },
        { at: 1100, type: "interrupt" },
      ],
      settleMs: 300,
    }
    const run = compareDuplex([provider], scenario, { sockets: { "qwen-live": sockets } })
    await vi.advanceTimersByTimeAsync(2500)
    const [result] = await run
    // scripted end of user speech at 600, first assistant output at 1000
    expect(result!.turnTakeLatencyMs).toBe(400)
    // the interrupt was reported and the model's output stopped after it (dropped locally)
    expect(result!.interruptEmitted).toBe(true)
    expect(result!.interruptReactionMs).toBe(0)
    expect(result!.audioAfterInterrupt).toBe(0)
    // the mic audio went up as session.input_audio.append frames
    const appended = sockets.sockets[0]!.sent.filter(s => (JSON.parse(s as string) as { type?: string }).type === "session.input_audio.append")
    expect(appended.length).toBeGreaterThan(0)
  })

  it("reads QWEN_LIVE_API_KEY first, then QWEN_API_KEY, then DASHSCOPE_API_KEY", async () => {
    const saved = { l: process.env.QWEN_LIVE_API_KEY, q: process.env.QWEN_API_KEY, d: process.env.DASHSCOPE_API_KEY }
    try {
      delete process.env.QWEN_LIVE_API_KEY
      delete process.env.DASHSCOPE_API_KEY
      process.env.QWEN_API_KEY = "qwen-key"
      const qwen = scriptedSocket()
      await makeQwenLive({ socket: qwen.factory }).start({ emit: spyEmit().emit, hooks: {} })
      expect(qwen.headers[0]).toEqual({ Authorization: "Bearer qwen-key" })
      process.env.QWEN_LIVE_API_KEY = "live-key"
      const live = scriptedSocket()
      await makeQwenLive({ socket: live.factory }).start({ emit: spyEmit().emit, hooks: {} })
      expect(live.headers[0]).toEqual({ Authorization: "Bearer live-key" })
      delete process.env.QWEN_LIVE_API_KEY
      delete process.env.QWEN_API_KEY
      process.env.DASHSCOPE_API_KEY = "dashscope-key"
      const dashscope = scriptedSocket()
      await makeQwenLive({ socket: dashscope.factory }).start({ emit: spyEmit().emit, hooks: {} })
      expect(dashscope.headers[0]).toEqual({ Authorization: "Bearer dashscope-key" })
    } finally {
      for (const [k, v] of [["QWEN_LIVE_API_KEY", saved.l], ["QWEN_API_KEY", saved.q], ["DASHSCOPE_API_KEY", saved.d]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it("refuses to start without a key, naming the variable", async () => {
    const saved = { l: process.env.QWEN_LIVE_API_KEY, q: process.env.QWEN_API_KEY, d: process.env.DASHSCOPE_API_KEY }
    delete process.env.QWEN_LIVE_API_KEY
    delete process.env.QWEN_API_KEY
    delete process.env.DASHSCOPE_API_KEY
    try {
      await expect(makeQwenLive().start({ emit: spyEmit().emit, hooks: {} })).rejects.toThrow(/QWEN_API_KEY/)
    } finally {
      for (const [k, v] of [["QWEN_LIVE_API_KEY", saved.l], ["QWEN_API_KEY", saved.q], ["DASHSCOPE_API_KEY", saved.d]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})

describe("Qwen Live provider declaration and selection", () => {
  it("is its own provider, next to qwen-realtime, with the canonical key variable and the shared ones as aliases", () => {
    const p = createQwenLiveProvider()
    expect(p.slug).toBe("qwen-live")
    expect(p.env).toEqual({ apiKey: "QWEN_LIVE_API_KEY", aliases: ["QWEN_API_KEY", "DASHSCOPE_API_KEY"] })
    expect(Object.keys(p.capabilities)).toEqual(["realtime"])
    expect(p.realtime!.capabilities.id).toBe("qwen-live")
    expect(qwenLive.realtime!.capabilities.id).toBe("qwen-live")
    // the qwen provider keeps qwen-realtime as its realtime engine
    expect(createQwenProvider().realtime!.capabilities.id).toBe("qwen-realtime")
  })

  it("VOICE_PROVIDER=qwen-live resolves to it, next to qwen-realtime", async () => {
    const mods = await import("../index.js")
    const registry = makeVoiceRegistry({ env: {}, providers: [mods.default as never, mods.qwenLive as never] } as never)
    const live = await resolveVoiceSelection({ VOICE_PROVIDER: "qwen-live" }, registry)
    expect(live).toMatchObject({ engine: "realtime", realtime: "qwen-live" })
    expect((await registry.realtime("qwen-live")).capabilities.id).toBe("qwen-live")
    const rt = await resolveVoiceSelection({ VOICE_PROVIDER: "qwen-realtime" }, registry)
    expect(rt).toMatchObject({ engine: "realtime", realtime: "qwen-realtime" })
  })

  it("the session carries the provider's duplex descriptor by default, and the server_vad one when turnDetection is server_vad", async () => {
    const registry = makeVoiceRegistry({ env: {}, providers: [createQwenLiveProvider({ apiKey: KEY }) as never] } as never)
    const provider = await registry.realtime("qwen-live")
    const session = await provider.start({ emit: spyEmit().emit, hooks: {} })
    expect(session.capabilities.duplex).toEqual(provider.capabilities.duplex)
    expect(session.capabilities.duplex).toBe(provider.capabilities.duplex)
    await session.close()

    const sock = scriptedSocket()
    const vadSession = await makeQwenLive({ apiKey: KEY, socket: sock.factory, turnDetection: "server_vad" }).start({ emit: spyEmit().emit, hooks: {} })
    sock.server.open()
    expect(sock.sent[0]).toMatchObject({ type: "session.update", session: { turn_detection: { type: "server_vad" } } })
    expect(vadSession.capabilities.duplex).toEqual({
      ...makeQwenLive().capabilities.duplex,
      duplexMode: "vadTurns",
      listensWhileSpeaking: false,
      userInterjectionsTakeTurn: true,
      vad: "server",
    })
    await vadSession.close()
  })
})
