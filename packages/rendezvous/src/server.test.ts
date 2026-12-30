import { describe, it, expect, afterEach, vi } from "vitest"
import { WebSocket } from "ws"
import { createRendezvousServer, RV_CLOSE, type RendezvousServer } from "./server.js"

let servers: RendezvousServer[] = []

async function start(
  opts: Parameters<typeof createRendezvousServer>[0] = {},
): Promise<{ server: RendezvousServer; url: string }> {
  const server = createRendezvousServer(opts)
  servers.push(server)
  const { port } = await server.listen(0, "127.0.0.1")
  return { server, url: `ws://127.0.0.1:${port}/v1` }
}

function dial(url: string, side: "daemon" | "client", token: string): WebSocket {
  return new WebSocket(`${url}?side=${side}&t=${encodeURIComponent(token)}`)
}

function opened(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve())
    ws.once("error", err => reject(err))
  })
}

/** Resolve with the close code when the socket closes (or rejects if it opens
 *  and stays open past the timeout). */
function closedCode(ws: WebSocket, timeoutMs = 2000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("expected close, socket stayed open")), timeoutMs)
    ws.once("close", code => {
      clearTimeout(timer)
      resolve(code)
    })
    ws.once("error", () => {
      // A refused upgrade surfaces as an error then close on the ws client.
    })
  })
}

function nextMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    ws.once("message", (data: Buffer) => resolve(data.toString("utf8")))
    ws.once("error", reject)
  })
}

afterEach(async () => {
  await Promise.all(servers.map(s => s.close().catch(() => {})))
  servers = []
})

describe("rendezvous server — matching + splice", () => {
  it("splices two sockets sharing a token and pipes bytes both ways", async () => {
    const { server, url } = await start()

    const daemon = dial(url, "daemon", "tok-splice")
    await opened(daemon)
    // Daemon is parked, waiting for its counterpart.
    expect(server.stats.parked).toBe(1)

    const client = dial(url, "client", "tok-splice")
    await opened(client)

    // client → daemon
    const atDaemon = nextMessage(daemon)
    client.send("ping-from-client")
    expect(await atDaemon).toBe("ping-from-client")

    // daemon → client
    const atClient = nextMessage(client)
    daemon.send("pong-from-daemon")
    expect(await atClient).toBe("pong-from-daemon")

    expect(server.stats.active).toBe(1)
    expect(server.stats.parked).toBe(0)
    expect(server.stats.totalSplices).toBe(1)

    daemon.close()
    client.close()
  })

  it("does not cross traffic between different tokens", async () => {
    const { url } = await start()
    const dA = dial(url, "daemon", "tokA")
    const dB = dial(url, "daemon", "tokB")
    await Promise.all([opened(dA), opened(dB)])
    const cA = dial(url, "client", "tokA")
    await opened(cA)

    const atClientA = nextMessage(cA)
    // dB is on a different token — its message must never reach cA.
    dB.send("wrong-token-traffic")
    dA.send("correct")
    expect(await atClientA).toBe("correct")

    dA.close()
    dB.close()
    cA.close()
  })

  it("refuses a third connection while a token is actively spliced (single-use / no eavesdropper)", async () => {
    const { server, url } = await start()
    const daemon = dial(url, "daemon", "tok-busy")
    await opened(daemon)
    const client = dial(url, "client", "tok-busy")
    await opened(client)
    // Pair is live; a third socket presenting the same token is refused.
    const intruder = dial(url, "client", "tok-busy")
    const code = await closedCode(intruder)
    expect(code).toBe(RV_CLOSE.tokenInUse)
    expect(server.stats.refused).toBeGreaterThanOrEqual(1)
    daemon.close()
    client.close()
  })

  it("refuses a second socket on the SAME side (double-park)", async () => {
    const { url } = await start()
    const d1 = dial(url, "daemon", "tok-dup")
    await opened(d1)
    const d2 = dial(url, "daemon", "tok-dup")
    const code = await closedCode(d2)
    expect(code).toBe(RV_CLOSE.tokenInUse)
    d1.close()
  })

  it("frees a token after the splice closes (reconnect can reuse it)", async () => {
    const { server, url } = await start()
    const d1 = dial(url, "daemon", "tok-reuse")
    await opened(d1)
    const c1 = dial(url, "client", "tok-reuse")
    await opened(c1)
    expect(server.stats.active).toBe(1)

    // Tear the pair down.
    const c1Closed = new Promise<void>(r => c1.once("close", () => r()))
    d1.close()
    await c1Closed
    // Give the server a tick to run its teardown.
    await new Promise(r => setTimeout(r, 50))
    expect(server.stats.active).toBe(0)

    // Same token can be used for a fresh splice.
    const d2 = dial(url, "daemon", "tok-reuse")
    await opened(d2)
    const c2 = dial(url, "client", "tok-reuse")
    await opened(c2)
    const atD2 = nextMessage(d2)
    c2.send("second-life")
    expect(await atD2).toBe("second-life")
    d2.close()
    c2.close()
  })
})

describe("rendezvous server — pre-splice frames", () => {
  const delay = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

  function collect(ws: WebSocket): string[] {
    const out: string[] = []
    ws.on("message", (data: Buffer) => out.push(data.toString("utf8")))
    return out
  }

  it("keeps frames sent by a client parked first and delivers them in order on splice", async () => {
    const { server, url } = await start()
    const client = dial(url, "client", "tok-early-client")
    await opened(client)
    client.send("early-1")
    client.send("early-2")
    await delay(30)

    const daemon = dial(url, "daemon", "tok-early-client")
    const got = collect(daemon)
    await opened(daemon)
    // A frame sent after the splice must not overtake the flushed ones.
    client.send("after-splice")
    await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(3))
    expect(got).toEqual(["early-1", "early-2", "after-splice"])
    expect(server.stats.active).toBe(1)

    daemon.close()
    client.close()
  })

  it("keeps frames sent by a daemon parked first", async () => {
    const { url } = await start()
    const daemon = dial(url, "daemon", "tok-early-daemon")
    await opened(daemon)
    daemon.send("daemon-early-1")
    daemon.send("daemon-early-2")
    await delay(30)

    const client = dial(url, "client", "tok-early-daemon")
    const got = collect(client)
    await opened(client)
    await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(2))
    expect(got).toEqual(["daemon-early-1", "daemon-early-2"])

    daemon.close()
    client.close()
  })

  it("drops a closed parked socket's frames before another socket parks on the token", async () => {
    const { server, url } = await start()
    const stale = dial(url, "client", "tok-replaced")
    await opened(stale)
    stale.send("stale-frame")
    await delay(20)
    const staleClosed = closedCode(stale)
    stale.close()
    await staleClosed
    await vi.waitFor(() => expect(server.stats.parked).toBe(0))

    const fresh = dial(url, "client", "tok-replaced")
    await opened(fresh)
    fresh.send("fresh-frame")
    await delay(20)

    const daemon = dial(url, "daemon", "tok-replaced")
    const got = collect(daemon)
    await opened(daemon)
    fresh.send("next-frame")
    await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(2))
    expect(got).toEqual(["fresh-frame", "next-frame"])
    expect(got).not.toContain("stale-frame")
    daemon.close()
    fresh.close()
  })

  it("drops a timed-out parked socket's frames before another socket parks on the token", async () => {
    const { server, url } = await start({ parkTimeoutMs: 80 })
    const stale = dial(url, "client", "tok-expired-early")
    await opened(stale)
    stale.send("stale-frame")
    const code = await closedCode(stale, 2000)
    expect(code).toBe(RV_CLOSE.parkTimeout)
    await vi.waitFor(() => expect(server.stats.parked).toBe(0))

    const fresh = dial(url, "client", "tok-expired-early")
    await opened(fresh)
    fresh.send("fresh-frame")
    await delay(20)

    const daemon = dial(url, "daemon", "tok-expired-early")
    const got = collect(daemon)
    await opened(daemon)
    await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(1))
    expect(got).toEqual(["fresh-frame"])
    daemon.close()
    fresh.close()
  })

  it("drops frames past the per-socket frame or byte cap and leaves the socket parked", async () => {
    const { server, url } = await start()
    const frames = dial(url, "client", "tok-over-frames")
    await opened(frames)
    let closed = false
    frames.once("close", () => {
      closed = true
    })
    frames.send("one")
    frames.send("two")
    await delay(10)
    frames.send("three")
    frames.send("later")
    await delay(30)
    expect(closed).toBe(false)
    expect(frames.readyState).toBe(WebSocket.OPEN)
    expect(server.stats.parked).toBe(1)
    const daemon = dial(url, "daemon", "tok-over-frames")
    const got = collect(daemon)
    await opened(daemon)
    frames.send("post")
    await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(1))
    expect(got).toEqual(["post"])
    daemon.close()
    frames.close()

    const bytes = dial(url, "client", "tok-over-bytes")
    await opened(bytes)
    let bytesClosed = false
    bytes.once("close", () => {
      bytesClosed = true
    })
    bytes.send(Buffer.alloc(8 * 1024 + 1, 0x61))
    bytes.send("later")
    await delay(30)
    expect(bytesClosed).toBe(false)
    expect(bytes.readyState).toBe(WebSocket.OPEN)
    const bytesDaemon = dial(url, "daemon", "tok-over-bytes")
    const bytesGot = collect(bytesDaemon)
    await opened(bytesDaemon)
    bytes.send("post")
    await vi.waitFor(() => expect(bytesGot.length).toBeGreaterThanOrEqual(1))
    expect(bytesGot).toEqual(["post"])
    bytesDaemon.close()
    bytes.close()
  })

  it("holds a second frame that lands exactly on the global byte cap", async () => {
    const { url } = await start()
    const sockets: WebSocket[] = []
    // 7 * 8192 = 57344 bytes; an 8th socket's two 4096-byte frames reach the
    // exact 65536-byte global cap (its own frames must not be counted twice).
    for (let i = 0; i < 7; i++) {
      const ws = dial(url, "client", `tok-exact-fill-${i}`)
      sockets.push(ws)
      await opened(ws)
      ws.send("f".repeat(8 * 1024))
      await delay(10)
    }
    const exact = dial(url, "client", "tok-exact-limit")
    sockets.push(exact)
    await opened(exact)
    exact.send("a".repeat(4096))
    await delay(10)
    exact.send("b".repeat(4096))
    await delay(20)

    const daemon = dial(url, "daemon", "tok-exact-limit")
    const got = collect(daemon)
    await opened(daemon)
    await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(2))
    expect(got).toEqual(["a".repeat(4096), "b".repeat(4096)])
    daemon.close()
    for (const ws of sockets) ws.close()
  })

  it("leaves a parked socket parked when the global cap is full, without partial or later early frames", async () => {
    const { server, url } = await start()
    const sockets: WebSocket[] = []
    for (let i = 0; i < 7; i++) {
      const ws = dial(url, "client", `tok-gfill-${i}`)
      sockets.push(ws)
      await opened(ws)
      ws.send("f".repeat(8 * 1024))
      await delay(10)
    }
    const first = dial(url, "client", "tok-gfull-first")
    sockets.push(first)
    await opened(first)
    first.send("H".repeat(4096))
    await delay(10)
    const second = dial(url, "client", "tok-gfull-second")
    sockets.push(second)
    await opened(second)
    second.send("Y".repeat(4096))
    await delay(10)

    let overClosed = false
    first.once("close", () => {
      overClosed = true
    })
    // The global cap is now exactly full (65536 bytes). This frame cannot be
    // kept: it drops `first`'s already-held frame and every later early frame,
    // and `first` stays parked.
    first.send("over-frame")
    first.send("later-frame")
    await delay(40)
    expect(overClosed).toBe(false)
    expect(first.readyState).toBe(WebSocket.OPEN)
    expect(server.stats.parked).toBe(9)

    const daemon = dial(url, "daemon", "tok-gfull-first")
    const got = collect(daemon)
    await opened(daemon)
    first.send("post-1")
    first.send("post-2")
    await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(2))
    expect(got).toEqual(["post-1", "post-2"])
    daemon.close()
    for (const ws of sockets) ws.close()
  })


  it("releases parked buffers on every exit path, then admits exactly 64 global frames", async () => {
    const { server, url } = await start({ parkTimeoutMs: 2_000 })
    const sockets: WebSocket[] = []
    const big = (ch: string): string => ch.repeat(4096)

    // close
    const byClose = dial(url, "client", "tok-churn-close")
    await opened(byClose)
    byClose.send(big("a"))
    byClose.send(big("b"))
    await delay(20)
    byClose.close()
    await vi.waitFor(() => expect(server.stats.parked).toBe(0))

    // error (abrupt client loss)
    const byError = dial(url, "client", "tok-churn-error")
    await opened(byError)
    byError.send(big("a"))
    byError.send(big("b"))
    await delay(20)
    byError.terminate()
    await vi.waitFor(() => expect(server.stats.parked).toBe(0))

    // timeout
    const byTimeout = dial(url, "client", "tok-churn-timeout")
    await opened(byTimeout)
    byTimeout.send(big("a"))
    byTimeout.send(big("b"))
    expect(await closedCode(byTimeout, 3_000)).toBe(RV_CLOSE.parkTimeout)
    await vi.waitFor(() => expect(server.stats.parked).toBe(0))

    // splice
    const bySplice = dial(url, "client", "tok-churn-splice")
    await opened(bySplice)
    bySplice.send(big("S"))
    bySplice.send(big("T"))
    await delay(20)
    const spliceDaemon = dial(url, "daemon", "tok-churn-splice")
    const spliceGot = collect(spliceDaemon)
    await opened(spliceDaemon)
    await vi.waitFor(() => expect(spliceGot.length).toBe(2))
    expect(spliceGot).toEqual([big("S"), big("T")])
    bySplice.send("after")
    await vi.waitFor(() => expect(spliceGot.length).toBe(3))
    expect(spliceGot[2]).toBe("after")
    spliceDaemon.close()
    bySplice.close()
    await vi.waitFor(() => expect(server.stats.active).toBe(0))

    // discard (past the per-socket cap)
    const byDiscard = dial(url, "client", "tok-churn-discard")
    await opened(byDiscard)
    byDiscard.send(big("a"))
    byDiscard.send(big("b"))
    await delay(20)
    byDiscard.send("over")
    await delay(20)
    expect(byDiscard.readyState).toBe(WebSocket.OPEN)
    byDiscard.close()
    await vi.waitFor(() => expect(server.stats.parked).toBe(0))

    // server close on a separate broker
    const extra = createRendezvousServer({ parkTimeoutMs: 60_000 })
    const { port: extraPort } = await extra.listen(0, "127.0.0.1")
    const extraClient = dial(`ws://127.0.0.1:${extraPort}/v1`, "client", "tok-churn-server-close")
    await opened(extraClient)
    extraClient.send("x")
    extraClient.send("y")
    await delay(10)
    const extraClosed = closedCode(extraClient, 2_000)
    await extra.close()
    expect(await extraClosed).toBe(1001)
    expect(extra.stats.parked).toBe(0)

    // Exact global byte cap after all those releases: 7 * 8192 = 57344, then
    // a socket's two 4096 frames make exactly 65536 and both are held.
    const fillBytes: WebSocket[] = []
    for (let i = 0; i < 7; i++) {
      const ws = dial(url, "client", `tok-churn-bfill-${i}`)
      fillBytes.push(ws)
      sockets.push(ws)
      await opened(ws)
      ws.send("f".repeat(8 * 1024))
      await delay(10)
    }
    const exact = dial(url, "client", "tok-churn-exact")
    sockets.push(exact)
    await opened(exact)
    exact.send("a".repeat(4096))
    await delay(10)
    exact.send("b".repeat(4096))
    await delay(20)
    // At the exact global byte cap, one more byte is dropped and the socket
    // stays parked (also catches any undercount from a double release).
    const overByte = dial(url, "client", "tok-churn-bover")
    sockets.push(overByte)
    await opened(overByte)
    overByte.send("z")
    await delay(20)
    expect(overByte.readyState).toBe(WebSocket.OPEN)
    const exactDaemon = dial(url, "daemon", "tok-churn-exact")
    const exactGot = collect(exactDaemon)
    await opened(exactDaemon)
    await vi.waitFor(() => expect(exactGot.length).toBe(2))
    expect(exactGot).toEqual(["a".repeat(4096), "b".repeat(4096)])
    exactDaemon.close()
    const overByteDaemon = dial(url, "daemon", "tok-churn-bover")
    const overByteGot = collect(overByteDaemon)
    await opened(overByteDaemon)
    overByte.send("post")
    await vi.waitFor(() => expect(overByteGot.length).toBe(1))
    expect(overByteGot).toEqual(["post"])
    overByteDaemon.close()
    overByte.close()
    for (const ws of fillBytes) ws.close()
    await vi.waitFor(() => expect(server.stats.parked).toBe(0))
    await vi.waitFor(() => expect(server.stats.active).toBe(0))

    // Exact global frame cap: 32 parked sockets * 2 tiny frames = 64 fit,
    // the 65th is dropped and its socket stays parked.
    const fillFrames: WebSocket[] = []
    for (let i = 0; i < 32; i++) {
      const ws = dial(url, "client", `tok-churn-ffill-${i}`)
      fillFrames.push(ws)
      sockets.push(ws)
      await opened(ws)
      ws.send("a")
      ws.send("b")
    }
    await delay(80)
    const over = dial(url, "client", "tok-churn-fover")
    sockets.push(over)
    await opened(over)
    over.send("x")
    await delay(30)
    expect(over.readyState).toBe(WebSocket.OPEN)

    const lastDaemon = dial(url, "daemon", "tok-churn-ffill-31")
    const lastGot = collect(lastDaemon)
    await opened(lastDaemon)
    await vi.waitFor(() => expect(lastGot.length).toBe(2))
    expect(lastGot).toEqual(["a", "b"])
    lastDaemon.close()

    const overDaemon = dial(url, "daemon", "tok-churn-fover")
    const overGot = collect(overDaemon)
    await opened(overDaemon)
    over.send("post")
    await vi.waitFor(() => expect(overGot.length).toBe(1))
    expect(overGot).toEqual(["post"])
    overDaemon.close()
    for (const ws of fillFrames) ws.close()
    over.close()
  })
})

describe("rendezvous server — hygiene", () => {
  it("closes a parked socket after the park timeout", async () => {
    const { url } = await start({ parkTimeoutMs: 100 })
    const daemon = dial(url, "daemon", "tok-lonely")
    await opened(daemon)
    const code = await closedCode(daemon, 2000)
    expect(code).toBe(RV_CLOSE.parkTimeout)
  })

  it("tears down an idle splice after the idle timeout", async () => {
    const { url } = await start({ idleTimeoutMs: 120 })
    const daemon = dial(url, "daemon", "tok-idle")
    await opened(daemon)
    const client = dial(url, "client", "tok-idle")
    await opened(client)
    const code = await closedCode(client, 2000)
    expect(code).toBe(RV_CLOSE.idleTimeout)
  })

  it("keeps a busy splice alive past the idle window (traffic resets it)", async () => {
    const { url } = await start({ idleTimeoutMs: 150 })
    const daemon = dial(url, "daemon", "tok-busy2")
    await opened(daemon)
    const client = dial(url, "client", "tok-busy2")
    await opened(client)

    // Send a message every 60ms for ~300ms — longer than the idle window, but
    // each message resets it, so the pair must stay open.
    let stillOpen = true
    client.once("close", () => {
      stillOpen = false
    })
    for (let i = 0; i < 5; i++) {
      client.send(`beat-${i}`)
      await new Promise(r => setTimeout(r, 60))
    }
    expect(stillOpen).toBe(true)
    daemon.close()
    client.close()
  })

  it("rejects an oversized message (maxMessageBytes)", async () => {
    const { url } = await start({ maxMessageBytes: 64 })
    const daemon = dial(url, "daemon", "tok-big")
    await opened(daemon)
    const client = dial(url, "client", "tok-big")
    await opened(client)
    const closed = new Promise<number>(r => client.once("close", code => r(code)))
    client.send("x".repeat(200)) // over the 64-byte cap
    const code = await closed
    // ws closes an over-limit connection with 1009 (message too big).
    expect(code === 1009 || code === RV_CLOSE.peerClosed).toBe(true)
    daemon.close()
  })

  it("rate-limits token attempts per IP", async () => {
    const { url } = await start({ rateLimit: { max: 2, windowMs: 60_000 } })
    // First two upgrades from this IP are allowed (they park).
    const a = dial(url, "daemon", "rl-1")
    await opened(a)
    const b = dial(url, "daemon", "rl-2")
    await opened(b)
    // Third upgrade from the same IP is refused at the HTTP upgrade layer.
    const c = dial(url, "daemon", "rl-3")
    await expect(opened(c)).rejects.toBeTruthy()
    a.close()
    b.close()
  })
})

describe("rendezvous server — malformed upgrades", () => {
  it("refuses a missing/invalid side", async () => {
    const { url } = await start()
    const ws = new WebSocket(`${url}?t=sometoken`)
    await expect(opened(ws)).rejects.toBeTruthy()
  })

  it("refuses a missing token", async () => {
    const { url } = await start()
    const ws = new WebSocket(`${url}?side=daemon`)
    await expect(opened(ws)).rejects.toBeTruthy()
  })

  it("refuses the wrong path", async () => {
    const { server } = await start()
    const addr = server.httpServer.address()
    const port = addr && typeof addr === "object" ? addr.port : 0
    const ws = new WebSocket(`ws://127.0.0.1:${port}/wrong?side=daemon&t=x`)
    await expect(opened(ws)).rejects.toBeTruthy()
  })
})

describe("rendezvous server — healthz endpoint", () => {
  it("returns healthy status with parked and active counts", async () => {
    const { server, url } = await start()
    const addr = server.httpServer.address()
    const port = addr && typeof addr === "object" ? addr.port : 0

    // Health endpoint should be available
    const response = await fetch(`http://127.0.0.1:${port}/healthz`)
    expect(response.status).toBe(200)

    const body = await response.json() as { status: string; parked: number; active: number }
    expect(body.status).toBe("ok")
    expect(body.parked).toBe(0)
    expect(body.active).toBe(0)
  })

  it("reflects parked sockets in health status", async () => {
    const { server, url } = await start()
    const addr = server.httpServer.address()
    const port = addr && typeof addr === "object" ? addr.port : 0

    // Park a daemon socket
    const daemon = dial(url, "daemon", "tok-health-parked")
    await opened(daemon)

    const response = await fetch(`http://127.0.0.1:${port}/healthz`)
    const body = await response.json() as { status: string; parked: number; active: number }
    expect(body.status).toBe("ok")
    expect(body.parked).toBe(1)
    expect(body.active).toBe(0)

    daemon.close()
  })

  it("reflects active splices in health status", async () => {
    const { server, url } = await start()
    const addr = server.httpServer.address()
    const port = addr && typeof addr === "object" ? addr.port : 0

    // Create an active splice
    const daemon = dial(url, "daemon", "tok-health-active")
    await opened(daemon)
    const client = dial(url, "client", "tok-health-active")
    await opened(client)

    const response = await fetch(`http://127.0.0.1:${port}/healthz`)
    const body = await response.json() as { status: string; parked: number; active: number }
    expect(body.status).toBe("ok")
    expect(body.parked).toBe(0)
    expect(body.active).toBe(1)

    daemon.close()
    client.close()
  })
})
