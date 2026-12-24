/**
 * Traffic of an ordinary pairing reaches the daemon with the operator's proof,
 * computed for each request when it is sent; a `host` pairing and the
 * `serve --connect` tunnel never carry one; a proof header put in a frame by the
 * far end never reaches the daemon. A real tunnel server forwards frames to a
 * small upstream that checks the proof the way the daemon does.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import WebSocket, { WebSocketServer } from "ws"
import { createTunnelServer, decodeData, encodeData, type FrameSink, type TunnelFrame } from "@agentproto/acp/tunnel"
import type { GatewayHandle } from "@agentproto/runtime"
import {
  checkOperatorProof,
  ensureOperatorCredentialFile,
  keyOfSecret,
  OPERATOR_CREDENTIAL_HEADER,
  readOperatorCredential,
  sha256Hex,
} from "@agentproto/runtime/operator-credential"
import { buildDaemonTunnelServerOptions, pairedOriginOf } from "../tunnel-serve.js"

const FP = "0123456789abcdef0123456789abcdef"

function memorySink(): { sink: FrameSink; sent: TunnelFrame[]; push: (f: TunnelFrame) => void } {
  const sent: TunnelFrame[] = []
  let onFrame: ((f: TunnelFrame) => void) | undefined
  const sink: FrameSink = {
    send: frame => void sent.push(frame),
    close: () => {},
    onFrame: handler => {
      onFrame = handler
      return () => {}
    },
    onClose: () => () => {},
    get isOpen() {
      return true
    },
  }
  return { sink, sent, push: f => onFrame?.(f) }
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("timed out waiting for a tunnel frame")
    await new Promise(r => setTimeout(r, 5))
  }
}

interface Seen {
  proof: string | undefined
  /** What the daemon would conclude: the origin the proof was signed with, or undefined when absent or wrong. */
  verdict: { kind: "paired"; origin: string } | undefined
  forwarding: string | undefined
}

describe("tunnel traffic and the operator proof", () => {
  let home: string
  let prevHome: string | undefined
  let upstream: Server
  let wss: WebSocketServer
  let base = ""
  let lastHttp: Seen | undefined
  let lastWs: Seen | undefined
  let lastBody = ""

  const verdictOf = (req: IncomingMessage, body: Uint8Array): Seen => {
    const proof = req.headers[OPERATOR_CREDENTIAL_HEADER] as string | undefined
    const secret = readOperatorCredential()
    const host = (req.headers.host ?? "").split(":")
    const verdict =
      proof === undefined || secret === undefined
        ? undefined
        : checkOperatorProof(keyOfSecret(secret), proof, {
            method: req.method ?? "GET",
            host: host[0]!,
            port: Number(host[1]),
            target: req.url ?? "/",
            bodySha256: sha256Hex(body),
          })
    return { proof, verdict, forwarding: req.headers["x-forwarded-for"] as string | undefined }
  }

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "tunnel-proof-"))
    prevHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    ensureOperatorCredentialFile()
    delete process.env.AGENTPROTO_SESSION_ID
    lastHttp = lastWs = undefined
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", c => chunks.push(c))
      req.on("end", () => {
        const body = Buffer.concat(chunks)
        lastBody = body.toString("utf8")
        lastHttp = verdictOf(req, body)
        res.end("ok")
      })
    })
    wss = new WebSocketServer({ noServer: true })
    upstream.on("upgrade", (req, socket, head) => {
      lastWs = verdictOf(req, new Uint8Array())
      wss.handleUpgrade(req, socket, head, ws => ws.close())
    })
    await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r))
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    wss.close()
    await new Promise<void>(r => upstream.close(() => r()))
    if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  })

  const origin = pairedOriginOf(FP)!
  const start = (proofOrigin: string | undefined, extra: Record<string, unknown> = {}) => {
    const { sink, sent, push } = memorySink()
    const gateway = { url: base, token: "daemon-token" } as unknown as GatewayHandle
    const server = createTunnelServer({
      sink,
      ...buildDaemonTunnelServerOptions({ gateway, label: "t", spawnPty: null, injectAuthToken: "daemon-token", ...(proofOrigin ? { pairedProofOrigin: proofOrigin } : {}), ...extra }),
    })
    let n = 0
    const request = async (frame: Partial<Extract<TunnelFrame, { t: "http_request" }>>, chunks?: string[]) => {
      const reqId = `r${++n}`
      push({ t: "http_request", reqId, method: "GET", path: "/x?y=1", headers: {}, ...frame } as TunnelFrame)
      if (chunks) {
        chunks.forEach((c, i) => push({ t: "http_request_chunk", reqId, data: encodeData(Buffer.from(c)), ...(i === chunks.length - 1 ? { end: true } : {}) } as TunnelFrame))
      }
      const res = await waitFor(() => sent.find((f): f is Extract<TunnelFrame, { t: "http_response" }> => f.t === "http_response" && f.reqId === reqId))
      expect(decodeData(res.body ?? "").toString("utf8")).toBe("ok")
      return res
    }
    return { server, request, sent, push }
  }

  it("an ordinary pairing signs each request: GET, a POST with a body, and a body sent in pieces", async () => {
    const { server, request } = start(origin)
    try {
      await request({ method: "GET", path: "/a?b=2" })
      expect(lastHttp?.verdict).toEqual({ kind: "paired", origin })
      await request({ method: "POST", path: "/c", body: encodeData(Buffer.from('{"k":1}')) })
      expect(lastHttp?.verdict).toEqual({ kind: "paired", origin })
      expect(lastBody).toBe('{"k":1}')
    } finally {
      await server.close()
    }
    const streamed = start(origin)
    try {
      await streamed.request({ method: "POST", path: "/d", bodyChunked: true }, ["aaa", "bbb", "ccc"])
      expect(lastBody).toBe("aaabbbccc")
      expect(lastHttp?.verdict).toEqual({ kind: "paired", origin })
    } finally {
      await streamed.server.close()
    }
  })

  it("a proof is for its own request: the one computed for another target or body does not verify", async () => {
    const { server, request } = start(origin)
    try {
      await request({ method: "GET", path: "/one" })
      const captured = lastHttp!.proof!
      const secret = readOperatorCredential()!
      const key = keyOfSecret(secret)
      const binding = { method: "GET", host: "127.0.0.1", port: Number(new URL(base).port), target: "/one", bodySha256: sha256Hex("") }
      expect(checkOperatorProof(key, captured, binding)).toEqual({ kind: "paired", origin })
      expect(checkOperatorProof(key, captured, { ...binding, target: "/two" })).toBeUndefined()
      expect(checkOperatorProof(key, captured, { ...binding, bodySha256: sha256Hex("x") })).toBeUndefined()
      expect(checkOperatorProof(key, captured, { ...binding, port: binding.port + 1 })).toBeUndefined()
    } finally {
      await server.close()
    }
  })

  it("without an origin (a host pairing, serve --connect) nothing is signed", async () => {
    const { server, request } = start(undefined, { pairingScope: "host", pairingFingerprint: FP })
    try {
      await request({ method: "GET", path: "/a" })
      expect(lastHttp?.proof).toBeUndefined()
    } finally {
      await server.close()
    }
  })

  it("a proof header sent by the far end never reaches the daemon, with or without an origin", async () => {
    const forged = { [OPERATOR_CREDENTIAL_HEADER]: "v1.1.00" + "0".repeat(62) }
    const none = start(undefined)
    try {
      await none.request({ method: "GET", path: "/a", headers: forged })
      expect(lastHttp?.proof).toBeUndefined()
    } finally {
      await none.server.close()
    }
    const signed = start(origin)
    try {
      await signed.request({ method: "GET", path: "/a", headers: forged })
      expect(lastHttp?.verdict).toEqual({ kind: "paired", origin })
      expect(lastHttp?.proof).not.toBe(forged[OPERATOR_CREDENTIAL_HEADER])
    } finally {
      await signed.server.close()
    }
  })

  it("proxy-forwarding headers from the far end are dropped on the signed path, so the proof is judged as a direct call", async () => {
    const { server, request } = start(origin)
    try {
      await request({ method: "GET", path: "/a", headers: { "x-forwarded-for": "203.0.113.7" } })
      expect(lastHttp?.forwarding).toBeUndefined()
      expect(lastHttp?.verdict).toEqual({ kind: "paired", origin })
    } finally {
      await server.close()
    }
  })

  it("no proof goes out when the operator's file cannot be read, or from inside a daemon session", async () => {
    rmSync(join(home, "operator-credential"))
    const { server, request } = start(origin)
    try {
      await request({ method: "GET", path: "/a" })
      expect(lastHttp?.proof).toBeUndefined()
    } finally {
      await server.close()
    }
    ensureOperatorCredentialFile()
    process.env.AGENTPROTO_SESSION_ID = "sess_inside"
    const inside = start(origin)
    try {
      await inside.request({ method: "GET", path: "/a" })
      expect(lastHttp?.proof).toBeUndefined()
    } finally {
      delete process.env.AGENTPROTO_SESSION_ID
      await inside.server.close()
    }
  })

  it("the terminal WebSocket of an ordinary pairing is signed for its exact URL at each opening; a forged header is dropped", async () => {
    const { server, push, sent } = start(origin)
    try {
      for (const id of ["w1", "w2"]) {
        push({ t: "ws_open", reqId: id, path: "/sessions/s1/pty?cols=80&rows=24", headers: { [OPERATOR_CREDENTIAL_HEADER]: "v1.1." + "0".repeat(64) } } as TunnelFrame)
        await waitFor(() => sent.find(f => f.t === "ws_open_ack" && (f as { reqId: string }).reqId === id))
        expect(lastWs?.verdict).toEqual({ kind: "paired", origin })
      }
    } finally {
      await server.close()
    }
    const plain = start(undefined)
    try {
      plain.push({ t: "ws_open", reqId: "w3", path: "/sessions/s1/pty", headers: { [OPERATOR_CREDENTIAL_HEADER]: "v1.1." + "0".repeat(64) } } as TunnelFrame)
      await waitFor(() => plain.sent.find(f => f.t === "ws_open_ack"))
      expect(lastWs?.proof).toBeUndefined()
    } finally {
      await plain.server.close()
    }
    void WebSocket
  })
})
