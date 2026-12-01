import { afterEach, describe, expect, it } from "vitest"
import { makeFakeRealtime } from "../../testing/fakes.js"
import type { VoiceEmit } from "../../types.js"
import { createVoiceClient, type AudioCapture, type AudioPlayer } from "../client.js"
import { createHttpClientSocket } from "../http-client.js"
import { createHttpWireSocket, type DownstreamSink, type HttpWireSocket } from "../http-server.js"
import { attachVoiceSocket } from "../server.js"

const tick = (ms = 0) => new Promise<void>(r => setTimeout(r, ms))

/** A fetch that routes to an in-process `HttpWireSocket`, like a host would. */
function loopback(server: HttpWireSocket, hooks: { postFail?: () => boolean; dropDownstream?: Array<() => void> } = {}) {
  const log = { posts: [] as Array<{ first: number; n: number; fin?: boolean }>, gets: [] as Array<string | null>, status: [] as number[] }
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      if (hooks.postFail?.()) throw new TypeError("network down")
      const body = JSON.parse(init.body as string)
      log.posts.push({ first: body.first, n: body.frames.length, ...(body.fin ? { fin: true } : {}) })
      const r = server.receiveUpstream(body)
      log.status.push(r.status)
      return new Response(JSON.stringify(r.body), { status: r.status })
    }
    const last = (init.headers as Record<string, string>)["Last-Event-ID"] ?? null
    log.gets.push(last)
    let sink!: DownstreamSink
    const enc = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        sink = { write: s => c.enqueue(enc.encode(s)), end: () => { try { c.close() } catch { /* closed */ } } }
        hooks.dropDownstream?.push(() => { server.detachDownstream(sink); try { c.close() } catch { /* closed */ } })
      },
    })
    const { status } = server.attachDownstream(sink, last)
    if (status !== 200) return new Response(null, { status })
    init.signal?.addEventListener("abort", () => server.detachDownstream(sink))
    return new Response(stream, { status: 200 })
  }) as unknown as typeof fetch
  return { fetch: fetchImpl, log }
}

const bytes = (...n: number[]) => Uint8Array.from(n)

describe("http server socket", () => {
  it("delivers upstream frames in sequence order, parks early batches, drops duplicates", () => {
    const s = createHttpWireSocket({ keepAliveMs: 0 })
    const got: string[] = []
    s.on("message", (d, bin) => got.push(bin ? `b${Array.from(d).join(",")}` : new TextDecoder().decode(d)))
    const t = (d: string) => ({ k: "t" as const, d })
    // batch [2,3] arrives before [0,1]
    expect(s.receiveUpstream({ first: 2, frames: [t("c"), t("d")] }).body.ack).toBe(0)
    expect(got).toEqual([])
    expect(s.receiveUpstream({ first: 0, frames: [t("a"), { k: "b", d: btoa("\u0001\u0002") }] }).body.ack).toBe(4)
    expect(got).toEqual(["a", "b1,2", "c", "d"])
    // a retried batch is not delivered twice; an overlapping one only adds its tail
    s.receiveUpstream({ first: 0, frames: [t("a")] })
    expect(s.receiveUpstream({ first: 3, frames: [t("d"), t("e")] }).body.ack).toBe(5)
    expect(got).toEqual(["a", "b1,2", "c", "d", "e"])
  })

  it("refuses malformed bodies and too many parked batches", () => {
    const s = createHttpWireSocket({ keepAliveMs: 0, maxParkedBatches: 1 })
    expect(s.receiveUpstream("nope").status).toBe(400)
    expect(s.receiveUpstream({ first: -1, frames: [] }).status).toBe(400)
    expect(s.receiveUpstream({ first: 0, frames: [{ k: "x", d: 1 }] }).status).toBe(400)
    expect(s.receiveUpstream({ first: 5, frames: [{ k: "t", d: "x" }] }).status).toBe(200)
    expect(s.receiveUpstream({ first: 9, frames: [{ k: "t", d: "y" }] }).status).toBe(400)
  })

  it("numbers downstream frames, replays after Last-Event-ID, and answers 410 once trimmed", () => {
    const s = createHttpWireSocket({ keepAliveMs: 0, replayBytes: 400 })
    const out: string[] = []
    const sink: DownstreamSink = { write: c => void out.push(c), end: () => undefined }
    s.send("one")
    s.send(bytes(1, 2))
    expect(s.attachDownstream(sink).status).toBe(200)
    expect(out.map(c => c.split("\n")[0])).toEqual(["id: 1", "id: 2"])
    // reconnect after id 1: only frame 2 is replayed
    out.length = 0
    s.detachDownstream(sink)
    s.send("three")
    expect(s.attachDownstream(sink, 1).status).toBe(200)
    expect(out.map(c => c.split("\n")[0])).toEqual(["id: 2", "id: 3"])
    // an ack trims, the replay buffer is bounded
    s.receiveUpstream({ first: 0, frames: [], ack: 3 })
    for (let i = 0; i < 20; i++) s.send("x".repeat(50))
    expect(s.attachDownstream(sink, 0).status).toBe(410)
  })

  it("close sends a close event, stops accepting frames and reports close once; the tail stays resumable", () => {
    const s = createHttpWireSocket({ keepAliveMs: 0 })
    let closes = 0
    s.on("close", () => closes++)
    const out: string[] = []
    let ended = false
    const sink: DownstreamSink = { write: c => void out.push(c), end: () => void (ended = true) }
    s.attachDownstream(sink)
    s.send("hi")
    s.close(1000, "done")
    s.close(1000, "done")
    s.send("late")
    expect(closes).toBe(1)
    expect(s.readyState).toBe(3)
    expect(ended).toBe(true)
    expect(out.at(-1)).toContain("event: close")
    expect(out.join("")).not.toContain("late")
    // a client that missed the end reconnects and still gets the close event
    const again: string[] = []
    let endedAgain = false
    s.attachDownstream({ write: c => void again.push(c), end: () => void (endedAgain = true) }, 1)
    expect(again.join("")).toContain("event: close")
    expect(endedAgain).toBe(true)
  })

  it("a client fin closes the socket like a hang up", () => {
    const s = createHttpWireSocket({ keepAliveMs: 0 })
    let closes = 0
    s.on("close", () => closes++)
    s.receiveUpstream({ first: 0, frames: [], fin: true })
    expect(closes).toBe(1)
    expect(s.readyState).toBe(3)
    expect(s.receiveUpstream({ first: 0, frames: [{ k: "t", d: "x" }] }).status).toBe(409)
  })
})

describe("http client socket against the server socket", () => {
  const open: Array<() => void> = []
  afterEach(() => void open.splice(0).forEach(f => f()))

  it("opens, delivers text and binary downstream in order, batches upstream sends in order", async () => {
    const server = createHttpWireSocket({ keepAliveMs: 0 })
    const lb = loopback(server)
    const client = createHttpClientSocket({ url: "http://host/call", fetch: lb.fetch, flushMs: 5 })
    open.push(() => client.close())
    client.binaryType = "arraybuffer"
    const events: string[] = []
    const down: unknown[] = []
    client.addEventListener("open", () => events.push("open"))
    client.addEventListener("message", ev => down.push(ev.data))
    const up: string[] = []
    server.on("message", (d, bin) => up.push(bin ? `b${d.byteLength}` : new TextDecoder().decode(d)))
    await tick(10)
    expect(events).toEqual(["open"])
    server.send('{"type":"ready"}')
    server.send(bytes(1, 0, 2, 0))
    server.send("after")
    await tick(10)
    expect(down[0]).toBe('{"type":"ready"}')
    expect(down[1]).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(down[1] as ArrayBuffer))).toEqual([1, 0, 2, 0])
    expect(down[2]).toBe("after")
    // many small sends leave in few POSTs, order kept
    for (let i = 0; i < 10; i++) client.send(new Int16Array([i, i]))
    client.send('{"type":"interrupt"}')
    await tick(30)
    expect(up).toEqual([...Array(10).fill("b4"), '{"type":"interrupt"}'])
    expect(lb.log.posts.length).toBeLessThan(11)
    expect(lb.log.posts[0]!.first).toBe(0)
  })

  it("retries a failed POST with the same sequence numbers: nothing lost, nothing doubled", async () => {
    const server = createHttpWireSocket({ keepAliveMs: 0 })
    let fails = 2
    const lb = loopback(server, { postFail: () => fails-- > 0 })
    const client = createHttpClientSocket({ url: "u", fetch: lb.fetch, flushMs: 2, retryDelayMs: 1 })
    open.push(() => client.close())
    const up: string[] = []
    server.on("message", d => up.push(new TextDecoder().decode(d)))
    await tick(5)
    client.send("a")
    await tick(3)
    client.send("b")
    await tick(60)
    expect(up).toEqual(["a", "b"])
  })

  it("resumes a dropped downstream with Last-Event-ID, without losing or repeating a frame", async () => {
    const server = createHttpWireSocket({ keepAliveMs: 0 })
    const drops: Array<() => void> = []
    const lb = loopback(server, { dropDownstream: drops })
    const client = createHttpClientSocket({ url: "u", fetch: lb.fetch, flushMs: 2, retryDelayMs: 1 })
    open.push(() => client.close())
    const down: string[] = []
    client.addEventListener("message", ev => down.push(ev.data as string))
    await tick(5)
    server.send("1")
    server.send("2")
    await tick(5)
    drops[0]!()
    server.send("3") // while no stream is attached
    await tick(30)
    server.send("4")
    await tick(5)
    expect(down).toEqual(["1", "2", "3", "4"])
    expect(lb.log.gets).toEqual([null, "2"])
  })

  it("fires error then close when the downstream cannot resume", async () => {
    const server = createHttpWireSocket({ keepAliveMs: 0, replayBytes: 60 })
    const drops: Array<() => void> = []
    const lb = loopback(server, { dropDownstream: drops })
    const client = createHttpClientSocket({ url: "u", fetch: lb.fetch, retryDelayMs: 1 })
    const ev: string[] = []
    client.addEventListener("error", () => ev.push("error"))
    client.addEventListener("close", () => ev.push("close"))
    await tick(5)
    // the client has seen nothing; the server then sends more than the replay buffer holds
    drops[0]!()
    for (let i = 0; i < 10; i++) server.send("x".repeat(40))
    await tick(30)
    expect(ev).toEqual(["error", "close"])
  })

  it("close() flushes the queue, sends fin, and fires close once", async () => {
    const server = createHttpWireSocket({ keepAliveMs: 0 })
    const lb = loopback(server)
    const client = createHttpClientSocket({ url: "u", fetch: lb.fetch, flushMs: 1000 })
    const up: string[] = []
    let serverClosed = 0
    server.on("message", d => up.push(new TextDecoder().decode(d)))
    server.on("close", () => serverClosed++)
    let closes = 0
    client.addEventListener("close", () => closes++)
    await tick(5)
    client.send('{"type":"end"}')
    client.close()
    client.close()
    await tick(20)
    expect(up).toEqual(['{"type":"end"}'])
    expect(serverClosed).toBe(1)
    expect(closes).toBe(1)
    expect(lb.log.posts.at(-1)!.fin).toBe(true)
  })

  it("ends the call when the server closes it, without reconnecting", async () => {
    const server = createHttpWireSocket({ keepAliveMs: 0 })
    const lb = loopback(server)
    const client = createHttpClientSocket({ url: "u", fetch: lb.fetch })
    let closes = 0
    client.addEventListener("close", () => closes++)
    await tick(5)
    server.close(1000, "done")
    await tick(10)
    expect(closes).toBe(1)
    expect(lb.log.gets).toHaveLength(1)
  })
})

describe("a voice call over HTTP, end to end", () => {
  it("runs the browser client against a session through attachVoiceSocket", async () => {
    const server = createHttpWireSocket({ keepAliveMs: 0 })
    const lb = loopback(server)
    const rt = makeFakeRealtime()
    let emit!: VoiceEmit
    attachVoiceSocket(server, {
      open: async ctx => {
        emit = ctx.emit
        return rt.start({ emit: ctx.emit, hooks: {} })
      },
      ready: { callId: "c1" },
    })
    const played: number[] = []
    const player: AudioPlayer = { enqueue: (p, r) => void played.push(p.length / r), flush: () => void (played.length = 0), queuedMs: () => 0, close: () => undefined }
    let push!: (s: Float32Array, r: number) => void
    const capture: AudioCapture = { start: async cb => void (push = cb), stop: () => undefined }
    const messages: string[] = []
    let ended = false
    const client = createVoiceClient({
      socket: createHttpClientSocket({ url: "u", fetch: lb.fetch, flushMs: 5 }),
      capture,
      player,
      onMessage: m => void messages.push(m.type),
      onEnd: () => void (ended = true),
    })
    await client.ready
    push(new Float32Array(1600).fill(0.2), 16_000)
    await tick(20)
    expect(rt.sessions[0]!.received.length).toBeGreaterThan(0)
    expect(rt.sessions[0]!.received[0]!.sampleRate).toBe(16_000)
    rt.sessions[0]!.vendorAudio(100)
    rt.sessions[0]!.vendorTurn("hello", "hi there")
    await tick(20)
    expect(played.length).toBe(1)
    expect(messages).toEqual(["ready", "user", "assistant", "complete"])
    client.end()
    await tick(40)
    expect(rt.sessions[0]!.closed).toBe(true)
    expect(messages.at(-1)).toBe("closed")
    expect(ended).toBe(true)
    expect(emit).toBeDefined()
  })
})
