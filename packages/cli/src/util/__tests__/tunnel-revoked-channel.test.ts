/**
 * A channel that ends (a revoked pairing's registry closes its sink) takes its
 * open connections with it: the terminal WebSocket it relayed to the daemon is
 * closed, and a request still in flight is aborted.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { WebSocketServer } from "ws"
import { createTunnelServer, type FrameSink, type TunnelFrame } from "@agentproto/acp/tunnel"
import type { GatewayHandle } from "@agentproto/runtime"
import { buildDaemonTunnelServerOptions } from "../tunnel-serve.js"

describe("a channel that ends", () => {
  let upstream: Server
  let wss: WebSocketServer
  let url = ""
  let upstreamClosed = false
  beforeEach(async () => {
    upstreamClosed = false
    upstream = createServer((_req, res) => res.writeHead(200).write("..."))
    wss = new WebSocketServer({ noServer: true })
    upstream.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => ws.on("close", () => (upstreamClosed = true))))
    await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r))
    url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    wss.close()
    upstream.closeAllConnections()
    await new Promise<void>(r => upstream.close(() => r()))
  })

  it("closes the relayed terminal WebSocket at once", async () => {
    const sent: TunnelFrame[] = []
    let onFrame: ((f: TunnelFrame) => void) | undefined
    let onClose: (() => void) | undefined
    const sink: FrameSink = {
      send: f => void sent.push(f),
      close: () => onClose?.(),
      onFrame: h => ((onFrame = h), () => {}),
      onClose: h => ((onClose = h as () => void), () => {}),
      get isOpen() {
        return true
      },
    }
    const server = createTunnelServer({ sink, ...buildDaemonTunnelServerOptions({ gateway: { url, token: "t" } as unknown as GatewayHandle, label: "t", spawnPty: null, pairedProofOrigin: "paired:01234567" }) })
    onFrame?.({ t: "ws_open", reqId: "w1", path: "/sessions/s/pty" } as TunnelFrame)
    const deadline = Date.now() + 5000
    while (!sent.some(f => f.t === "ws_open_ack") && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
    expect(sent.some(f => f.t === "ws_open_ack")).toBe(true)
    expect(upstreamClosed).toBe(false)
    sink.close("pairing_revoked")
    while (!upstreamClosed && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
    expect(upstreamClosed).toBe(true)
    await server.close()
  })
})
