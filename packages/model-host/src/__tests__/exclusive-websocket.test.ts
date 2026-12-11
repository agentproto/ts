import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BailGate,
  ModelHostError,
  createWebSocketTransport,
  type WebSocketFactory,
  type WebSocketLike,
} from "../index"

const T0 = Date.UTC(2026, 11, 10)

describe("BailGate", () => {
  const ids = () => {
    let n = 0
    return () => `b${++n}`
  }

  it("grants the first caller and refuses the next with who holds it and when to retry", () => {
    const g = new BailGate({ idleTimeoutSeconds: 60, newId: ids() })
    const a = g.acquire("alice", T0)
    expect(a.ok).toBe(true)
    const b = g.acquire("bob", T0 + 10_000)
    expect(b).toEqual({ ok: false, heldBy: "alice", retryAfterSeconds: 50 })
    // the same holder on a second connection is refused too: one client at a time
    expect(g.acquire("alice", T0 + 10_000).ok).toBe(false)
  })

  it("frees on release (idempotent, wrong id is a no-op) and the next caller gets it", () => {
    const g = new BailGate({ idleTimeoutSeconds: 60, newId: ids() })
    const a = g.acquire("alice", T0)
    if (!a.ok) throw new Error("expected a grant")
    expect(g.release("not-mine")).toBe(false)
    expect(g.current(T0)?.holder).toBe("alice")
    expect(g.release(a.bail.id)).toBe(true)
    expect(g.release(a.bail.id)).toBe(false)
    expect(g.acquire("bob", T0).ok).toBe(true)
  })

  it("frees after the idle timeout; activity pushes the deadline back", () => {
    const g = new BailGate({ idleTimeoutSeconds: 60, newId: ids() })
    const a = g.acquire("alice", T0)
    if (!a.ok) throw new Error("expected a grant")
    expect(g.touch(a.bail.id, T0 + 59_000)).toBe(true)
    expect(g.current(T0 + 100_000)?.holder).toBe("alice") // 41 s since the touch
    expect(g.current(T0 + 119_000)).toBeUndefined() // 60 s since the touch
    expect(g.touch(a.bail.id, T0 + 119_000)).toBe(false) // an expired bail cannot be revived
    expect(g.acquire("bob", T0 + 119_000).ok).toBe(true)
  })

  it("retryAfterSeconds is never below 1 and idleRemainingMs reports the deadline", () => {
    const g = new BailGate({ idleTimeoutSeconds: 60, newId: ids() })
    g.acquire("alice", T0)
    const r = g.acquire("bob", T0 + 59_999)
    expect(r).toMatchObject({ ok: false, retryAfterSeconds: 1 })
    expect(g.idleRemainingMs(T0 + 20_000)).toBe(40_000)
    expect(g.idleRemainingMs(T0 + 60_000)).toBeUndefined()
  })

  it("refuses a non-positive idle timeout", () => {
    expect(() => new BailGate({ idleTimeoutSeconds: 0 })).toThrow(RangeError)
    expect(() => new BailGate({ idleTimeoutSeconds: -1 })).toThrow(RangeError)
  })
})

type Listener = (ev: any) => void
class FakeSocket implements WebSocketLike {
  readyState = 0
  binaryType?: string
  sent: Array<string | ArrayBufferLike | ArrayBufferView> = []
  closedWith?: { code?: number; reason?: string }
  private ls: Record<string, Listener[]> = {}
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  addEventListener(type: string, l: Listener) {
    ;(this.ls[type] ??= []).push(l)
  }
  emit(type: string, ev: unknown = {}) {
    for (const l of this.ls[type] ?? []) l(ev)
  }
  send(d: string | ArrayBufferLike | ArrayBufferView) {
    this.sent.push(d)
  }
  close(code?: number, reason?: string) {
    if (this.readyState === 3) return
    this.readyState = 3
    this.closedWith = { code, reason }
    this.emit("close")
  }
  open() {
    this.readyState = 1
    this.emit("open")
  }
}

function harness(over: Partial<Parameters<typeof createWebSocketTransport>[0]> = {}) {
  const sockets: FakeSocket[] = []
  const impl: WebSocketFactory = (url, init) => {
    const s = new FakeSocket(url, init.headers)
    sockets.push(s)
    queueMicrotask(() => s.open())
    return s
  }
  const bail = new BailGate({ idleTimeoutSeconds: 30 })
  const t = createWebSocketTransport({ baseUrl: "wss://model.example", token: "tok", webSocketImpl: impl, bail, ...over })
  return { t, sockets, bail }
}

describe("WebSocket transport", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("puts the token in the handshake header only, never in the URL, and maps http to ws", async () => {
    const { t, sockets } = harness({ baseUrl: "https://model.example/api/", bail: undefined })
    await t.open({ path: "/session", query: { v: "1" }, holder: "a" })
    expect(sockets[0]!.url).toBe("wss://model.example/api/session?v=1")
    expect(sockets[0]!.headers.authorization).toBe("Bearer tok")
    expect(sockets[0]!.url).not.toContain("tok")
    expect(sockets[0]!.binaryType).toBe("arraybuffer")
  })

  it("refuses a credential header, an absolute URL and clear text outside loopback", async () => {
    const { t } = harness()
    await expect(t.open({ path: "/s", holder: "a", headers: { Authorization: "Bearer mine" } })).rejects.toMatchObject({ code: "invalid_request" })
    await expect(t.open({ path: "wss://evil.example/s", holder: "a" })).rejects.toMatchObject({ code: "invalid_request" })
    await expect(t.open({ path: "//evil.example/s", holder: "a" })).rejects.toMatchObject({ code: "invalid_request" })
    expect(() => createWebSocketTransport({ baseUrl: "ws://model.example" })).toThrow(ModelHostError)
    expect(() => createWebSocketTransport({ baseUrl: "ftp://model.example" })).toThrow(ModelHostError)
    expect(() => createWebSocketTransport({ baseUrl: "ws://127.0.0.1:9" })).not.toThrow()
    expect(() => createWebSocketTransport({ baseUrl: "ws://model.example", allowInsecure: true })).not.toThrow()
  })

  it("carries text and binary both ways, in order, and ends the iteration on close", async () => {
    const { t, sockets } = harness()
    const s = await t.open({ path: "/s", holder: "a" })
    s.send("hello")
    s.send(new Uint8Array([1, 2]))
    expect(sockets[0]!.sent).toEqual(["hello", new Uint8Array([1, 2])])
    sockets[0]!.emit("message", { data: "one" })
    sockets[0]!.emit("message", { data: new Uint8Array([9, 8]).buffer })
    const got: unknown[] = []
    const it = s.messages()[Symbol.asyncIterator]()
    got.push((await it.next()).value, (await it.next()).value)
    expect(got).toEqual(["one", new Uint8Array([9, 8])])
    const pending = it.next()
    s.close()
    expect((await pending).done).toBe(true)
    expect(await s.closed).toBe("client")
  })

  it("is exclusive: a second open is refused with a retry hint while the first lives, and works after it closes", async () => {
    const { t, bail } = harness()
    const first = await t.open({ path: "/s", holder: "a" })
    expect(bail.current(Date.now())?.holder).toBe("a")
    await expect(t.open({ path: "/s", holder: "b" })).rejects.toMatchObject({
      code: "capacity_unavailable",
      detail: "exclusive_bail_held",
      retryAfterSeconds: 30,
    })
    first.close()
    expect(bail.current(Date.now())).toBeUndefined()
    const second = await t.open({ path: "/s", holder: "b" })
    expect(second.bail?.holder).toBe("b")
  })

  it("releases on a remote disconnection and on a socket error", async () => {
    const { t, sockets, bail } = harness()
    const a = await t.open({ path: "/s", holder: "a" })
    sockets[0]!.emit("close")
    expect(await a.closed).toBe("remote")
    expect(bail.current(Date.now())).toBeUndefined()

    const b = await t.open({ path: "/s", holder: "b" })
    sockets[1]!.emit("error")
    expect(await b.closed).toBe("error")
    expect(sockets[1]!.closedWith?.reason).toBe("error")
    expect(bail.current(Date.now())).toBeUndefined()
    await expect(t.open({ path: "/s", holder: "c" })).resolves.toBeDefined()
  })

  it("releases and closes the socket after the idle timeout; traffic in either direction resets it", async () => {
    const { t, sockets, bail } = harness()
    const s = await t.open({ path: "/s", holder: "a" })
    await vi.advanceTimersByTimeAsync(20_000)
    s.send("ping") // 20 s: resets
    await vi.advanceTimersByTimeAsync(20_000)
    sockets[0]!.emit("message", { data: "pong" }) // 40 s: resets again
    await vi.advanceTimersByTimeAsync(29_000)
    expect(bail.current(Date.now())?.holder).toBe("a") // 69 s total, 29 s idle
    let ended = false
    void s.closed.then(() => (ended = true))
    await vi.advanceTimersByTimeAsync(1_500)
    expect(await s.closed).toBe("idle")
    expect(ended).toBe(true)
    expect(sockets[0]!.closedWith).toEqual({ code: 4000, reason: "idle" })
    expect(bail.current(Date.now())).toBeUndefined()
    expect(() => s.send("late")).toThrow(ModelHostError)
    await expect(t.open({ path: "/s", holder: "b" })).resolves.toBeDefined()
  })

  it("a failed handshake frees the bail at once (error, early close, timeout)", async () => {
    const bail = new BailGate({ idleTimeoutSeconds: 30 })
    const make = (script: (s: FakeSocket) => void, connectTimeoutMs?: number) =>
      createWebSocketTransport({
        baseUrl: "wss://model.example",
        bail,
        connectTimeoutMs,
        webSocketImpl: (url, init) => {
          const s = new FakeSocket(url, init.headers)
          queueMicrotask(() => script(s))
          return s
        },
      })
    await expect(make(s => s.emit("error")).open({ path: "/s", holder: "a" })).rejects.toMatchObject({ code: "network_error" })
    expect(bail.current(Date.now())).toBeUndefined()
    await expect(make(s => s.close()).open({ path: "/s", holder: "a" })).rejects.toMatchObject({ code: "network_error" })
    expect(bail.current(Date.now())).toBeUndefined()
    const p = make(() => undefined, 1_000).open({ path: "/s", holder: "a" })
    const assertion = expect(p).rejects.toMatchObject({ code: "network_error" })
    await vi.advanceTimersByTimeAsync(1_001)
    await assertion
    expect(bail.current(Date.now())).toBeUndefined()
  })

  it("a factory that throws frees the bail and reports a typed error", async () => {
    const bail = new BailGate({ idleTimeoutSeconds: 30 })
    const t = createWebSocketTransport({
      baseUrl: "wss://model.example",
      bail,
      webSocketImpl: () => {
        throw new Error("boom")
      },
    })
    await expect(t.open({ path: "/s", holder: "a" })).rejects.toMatchObject({ code: "network_error" })
    expect(bail.current(Date.now())).toBeUndefined()
  })

  it("breaking out of the message loop ends the session and frees the bail", async () => {
    const { t, sockets, bail } = harness()
    const s = await t.open({ path: "/s", holder: "a" })
    sockets[0]!.emit("message", { data: "x" })
    for await (const _m of s.messages()) break
    expect(await s.closed).toBe("client")
    expect(bail.current(Date.now())).toBeUndefined()
  })

  it("the idle clock starts when the session opens, not when the bail was taken", async () => {
    const bail = new BailGate({ idleTimeoutSeconds: 10 })
    const sockets: FakeSocket[] = []
    const t = createWebSocketTransport({
      baseUrl: "wss://model.example",
      bail,
      webSocketImpl: (url, init) => {
        const s = new FakeSocket(url, init.headers)
        sockets.push(s)
        setTimeout(() => s.open(), 8_000) // slow handshake, close to the idle timeout
        return s
      },
    })
    const p = t.open({ path: "/s", holder: "a" })
    await vi.advanceTimersByTimeAsync(8_000)
    const s = await p
    await vi.advanceTimersByTimeAsync(9_000) // 17 s after the acquire, 9 s after the open
    expect(bail.current(Date.now())?.holder).toBe("a")
    s.close()
  })

  it("refuses a non-positive connect timeout", () => {
    expect(() => createWebSocketTransport({ baseUrl: "wss://model.example", connectTimeoutMs: 0 })).toThrow(RangeError)
  })

  it("without a gate, sessions are not exclusive", async () => {
    const { t } = harness({ bail: undefined })
    await t.open({ path: "/s", holder: "a" })
    await expect(t.open({ path: "/s", holder: "b" })).resolves.toBeDefined()
  })
})
