/** The proof on a real HTTP request: bound to the body as read, to the port, and counted per route. */
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { currentCallerProof } from "../context.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders, OPERATOR_CREDENTIAL_HEADER } from "../client.js"
import { markScopedRequest, withRequestProof } from "../request.js"
import { clearSessionCredentials, mintSessionToken } from "../../sessions/credentials.js"
import { configureClaimClassifier } from "../counts.js"
import { reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"
import { HTTP_RESERVED_ROUTES, httpReservedActOf } from "../http-routes.js"
import { openAnswering } from "../../__tests__/helpers/open-answering.js"

let home: string
let prev: string | undefined
let server: Server
let answers: Array<{ kind: string; of?: string }>

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "op-req-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  // This suite is about the proof and the counts, not about who may answer: every act is open.
  openAnswering()
  resetReservedActCounts()
  answers = []
  server = createServer(
    withRequestProof((req, res) => {
      void (async () => {
        let raw = ""
        for await (const c of req) raw += c
        answers.push(currentCallerProof() as { kind: string; of?: string })
        res.writeHead(raw === "boom" ? 500 : 200)
        res.end("{}")
      })()
    }),
  )
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
})
afterEach(async () => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  await new Promise<void>(r => server.close(() => r()))
  rmSync(home, { recursive: true, force: true })
})

const port = (): number => (server.address() as AddressInfo).port
const urlOf = (path: string, host = "127.0.0.1"): string => `http://${host}:${port()}${path}`

async function send(path: string, init: { method?: string; body?: string; signFor?: { path?: string; body?: string; port?: number; method?: string }; headers?: Record<string, string> } = {}): Promise<void> {
  const method = init.method ?? "POST"
  const signed = init.signFor
    ? operatorCredentialHeaders({
        url: `http://127.0.0.1:${init.signFor.port ?? port()}${init.signFor.path ?? path}`,
        method: init.signFor.method ?? method,
        body: init.signFor.body ?? init.body,
        env: {},
      })
    : {}
  const res = await fetch(urlOf(path), { method, ...(init.body !== undefined ? { body: init.body } : {}), headers: { ...signed, ...(init.headers ?? {}) } })
  await res.text()
}

describe("operator proof on a real request", () => {
  it("a proof for this exact request makes the call the operator's", async () => {
    await send("/permissions/abc", { body: '{"decision":"deny"}', signFor: {} })
    expect(answers).toEqual([{ kind: "operator" }])
  })

  it("the same proof does not carry to another body, path, method or port", async () => {
    await send("/permissions/abc", { body: '{"decision":"allow"}', signFor: { body: '{"decision":"deny"}' } })
    await send("/permissions/abc", { body: "{}", signFor: { path: "/permissions/other" } })
    await send("/permissions/abc", { body: "{}", signFor: { method: "PATCH" } })
    await send("/permissions/abc", { body: "{}", signFor: { port: port() + 1 } })
    expect(answers.map(a => a.kind)).toEqual(["invalid", "invalid", "invalid", "invalid"])
  })

  it("a proof for a request with no body works for a GET, and the body is still readable by the handler", async () => {
    await send("/x", { method: "GET", signFor: {} })
    await send("/x", { body: "hello", signFor: {} })
    expect(answers.map(a => a.kind)).toEqual(["operator", "operator"])
  })

  it("a stale proof, a forwarded request and a made-up header are invalid, never anonymous", async () => {
    await send("/x", { method: "GET", headers: { [OPERATOR_CREDENTIAL_HEADER]: "v1.1.00" } })
    await send("/x", { method: "GET", signFor: {}, headers: { "x-forwarded-for": "1.2.3.4" } })
    await send("/x", { method: "GET", headers: { [OPERATOR_CREDENTIAL_HEADER]: "garbage" } })
    expect(answers).toEqual([
      { kind: "invalid", of: "operator-proof" },
      { kind: "invalid", of: "operator-proof" },
      { kind: "invalid", of: "operator-proof" },
    ])
  })

  it("the Host header alone does not carry a proof to another port", async () => {
    const signed = operatorCredentialHeaders({ url: `http://127.0.0.1:${port() + 1}/x`, method: "GET", env: {} })
    const res = await fetch(urlOf("/x"), { headers: { ...signed, host: `127.0.0.1:${port() + 1}` } }).catch(() => undefined)
    await res?.text()
    // Node's fetch refuses to override Host; either way no request becomes the operator's.
    expect(answers.every(a => a.kind !== "operator")).toBe(true)
  })
})

/** Wait for an observable condition, never for a fixed time. */
async function until(cond: () => boolean, what = "condition"): Promise<void> {
  const end = Date.now() + 5000
  while (!cond()) {
    if (Date.now() > end) throw new Error(`${what} never became true`)
    await new Promise(r => setImmediate(r))
  }
}

describe("a connection that closes before the answer is finished", () => {
  let slow: Server
  const errors: unknown[] = []
  const onError = (e: unknown): void => void errors.push(e)
  /** Requests the handler has seen, the answers it holds back, and the responses whose connection is over. */
  let arrived = 0
  let closed = 0
  let held: Array<() => void> = []
  beforeEach(async () => {
    errors.length = 0
    arrived = 0
    closed = 0
    held = []
    process.on("uncaughtException", onError)
    process.on("unhandledRejection", onError)
    slow = createServer(
      withRequestProof((req, res) => {
        arrived++
        res.once("close", () => closed++)
        if (req.url === "/mcp/too-big") {
          // like a body limit: answer 413 once enough of the body came in, then drop the request
          let seen = 0
          req.on("data", c => {
            seen += (c as Buffer).length
            if (seen > 1_000_000 && !res.headersSent) {
              res.writeHead(413)
              res.end("{}")
              req.destroy()
            }
          })
          req.on("error", () => {})
          return
        }
        // answered when the test says so, after the body was consumed
        held.push(() => {
          res.writeHead(200)
          res.end("{}")
        })
        req.resume()
      }),
    )
    await new Promise<void>(r => slow.listen(0, "127.0.0.1", r))
  })
  afterEach(async () => {
    process.off("uncaughtException", onError)
    process.off("unhandledRejection", onError)
    await new Promise<void>(r => slow.close(() => r()))
  })
  const slowPort = (): number => (slow.address() as AddressInfo).port
  const settle = async (): Promise<void> => {
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
  }
  const releaseAll = (): void => {
    for (const answer of held.splice(0)) answer()
  }

  /** Send a request on a raw socket; once the server has the request, drop the connection, then let it answer. */
  async function dropped(path: string, signed: boolean, body = "{}"): Promise<void> {
    const { connect } = await import("node:net")
    const url = `http://127.0.0.1:${slowPort()}${path}`
    const proof = signed ? operatorCredentialHeaders({ url, method: "POST", body, env: {} })[OPERATOR_CREDENTIAL_HEADER] : undefined
    const before = arrived
    const sock = connect(slowPort(), "127.0.0.1", () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${slowPort()}\r\nContent-Length: ${body.length}\r\n${proof ? `${OPERATOR_CREDENTIAL_HEADER}: ${proof}\r\n` : ""}\r\n${body}`)
    })
    sock.on("error", () => {})
    await until(() => arrived > before, "the server to see the request")
    sock.destroy()
    await until(() => sock.destroyed, "the client socket to be gone")
    releaseAll()
  }

  it("never raises in the daemon, with or without a proof, and the next request is served", async () => {
    await dropped("/permissions/x", true)
    await dropped("/permissions/x", false)
    await dropped("/x", true)
    await until(() => closed >= 3, "the three responses to be over")
    await settle()
    expect(errors).toEqual([])
    // a route and /mcp, answered after the body was consumed and the request was torn down
    for (const path of ["/permissions/ok", "/mcp"]) {
      for (const signed of [true, false]) {
        const url = `http://127.0.0.1:${slowPort()}${path}`
        const headers = signed ? operatorCredentialHeaders({ url, method: "POST", body: "{}", env: {} }) : {}
        const pending = fetch(url, { method: "POST", body: "{}", headers })
        await until(() => held.length > 0, "the request to arrive")
        releaseAll()
        const res = await pending
        expect(res.status).toBe(200)
        await res.text()
      }
    }
    await settle()
    expect(errors).toEqual([])
  })

  it("a body refused as too large (413) ends the connection without an error, with or without a proof", async () => {
    const big = JSON.stringify({ pad: "x".repeat(6_000_000) })
    let done = 0
    for (const signed of [true, false]) {
      const url = `http://127.0.0.1:${slowPort()}/mcp/too-big`
      const headers = signed ? operatorCredentialHeaders({ url, method: "POST", body: big, env: {} }) : {}
      await fetch(url, { method: "POST", body: big, headers }).then(r => r.text()).catch(() => undefined)
      done++
      await until(() => closed >= done, "the response to be over")
    }
    await settle()
    expect(errors).toEqual([])
  })

  it("the proof is read from what the request carried when it arrived: a closed connection does not make an operator invalid", async () => {
    resetReservedActCounts()
    const url = `http://127.0.0.1:${slowPort()}/permissions/ok`
    const pending = fetch(url, { method: "POST", body: "{}", headers: operatorCredentialHeaders({ url, method: "POST", body: "{}", env: {} }) })
    await until(() => held.length > 0, "the request to arrive")
    releaseAll()
    await (await pending).text()
    await until(() => reservedActsReport().reservedActs.permission_answer!.calls >= 1, "the call to be counted")
    expect(errors).toEqual([])
    expect(reservedActsReport().reservedActs.permission_answer!.byProof).toEqual({ operator: 1 })
  })
})

describe("the connection is gone when the response finishes", () => {
  it("nothing reads req.socket after arrival: counting a finished response never raises and keeps the proof", async () => {
    const { EventEmitter } = await import("node:events")
    resetReservedActCounts()
    const url = "/permissions/x"
    const port = 18791
    const proof = operatorCredentialHeaders({ url: `http://127.0.0.1:${port}${url}`, method: "POST", env: {} })[OPERATOR_CREDENTIAL_HEADER]!
    for (const [path, headers] of [
      [url, { host: `127.0.0.1:${port}`, [OPERATOR_CREDENTIAL_HEADER]: proof }],
      [url, { host: `127.0.0.1:${port}` }],
      ["/mcp", { host: `127.0.0.1:${port}`, [OPERATOR_CREDENTIAL_HEADER]: proof }],
    ] as const) {
      const req = Object.assign(new EventEmitter(), { method: "POST", url: path, headers: { ...headers }, socket: { remoteAddress: "127.0.0.1", localPort: port } as unknown, push: () => true }) as never as import("node:http").IncomingMessage
      const res = Object.assign(new EventEmitter(), { statusCode: 200 }) as never as import("node:http").ServerResponse
      const ran = new Promise<void>(done => withRequestProof(() => done())(req, res))
      // the request is torn down before the response finishes: Node sets req.socket to null
      ;(req as unknown as { socket: unknown }).socket = null
      expect(() => res.emit("finish")).not.toThrow()
      // The gate reads the setting asynchronously: let it finish while this test's home, which opens the act, still exists.
      await ran
    }
    const act = reservedActsReport().reservedActs.permission_answer!
    expect(act.byProof.invalid).toBeUndefined()
    expect(act.byProof.operator ?? 0).toBeLessThanOrEqual(1)
  })
})

describe("claims read as the daemon reads them", () => {
  afterEach(() => configureClaimClassifier(() => "unknown"))

  it("uses the daemon's resolver: an attested or Codex claim is a claim, not anonymous", async () => {
    configureClaimClassifier(() => "external", req => (req.headers["x-agentproto-claude-session"] ? `cc:${String(req.headers["x-agentproto-claude-session"])}` : undefined))
    await send("/permissions/abc", { body: "{}", headers: { "x-agentproto-claude-session": "abc123" } })
    await until(() => reservedActsReport().reservedActs.permission_answer!.calls >= 1, "the call to be counted")
    expect(answers).toEqual([{ kind: "claim", claimedSessionId: "cc:abc123" }])
    expect(reservedActsReport().reservedActs.permission_answer!.claimClasses).toEqual({ external: 1 })
  })
})

describe("claims against a session token, as the daemon resolves them", () => {
  afterEach(() => {
    configureClaimClassifier(() => "unknown")
    clearSessionCredentials()
  })

  it("a valid token with a Codex thread claim that resolves to its session stays the session's", async () => {
    const token = mintSessionToken("sess-a")
    configureClaimClassifier(() => "delivered", req => (req.url?.includes("callerSessionId=codex%3At1") ? "sess-a" : undefined))
    await send("/x?callerSessionId=codex%3At1", { method: "GET", headers: { "x-agentproto-session-token": token } })
    expect(answers).toEqual([{ kind: "session", sessionId: "sess-a" }])
  })

  it("without that resolution the same claim contradicts the token", async () => {
    const token = mintSessionToken("sess-a")
    configureClaimClassifier(() => "delivered", () => "codex:t1")
    await send("/x?callerSessionId=codex%3At1", { method: "GET", headers: { "x-agentproto-session-token": token } })
    expect(answers).toEqual([{ kind: "invalid", of: "session-token" }])
  })
})

describe("orchestrator scope", () => {
  it("a request the host verified by scope token is counted as scope, never refused-to-be", async () => {
    server.removeAllListeners("request")
    server.on(
      "request",
      withRequestProof((req, res) => {
        markScopedRequest(req)
        req.resume()
        req.on("end", () => {
          answers.push(currentCallerProof() as { kind: string })
          res.writeHead(200)
          res.end("{}")
        })
      }),
    )
    await send("/mcp/orchestrator?scope=t", { method: "GET" })
    await until(() => reservedActsReport().callerProofs.scope === 1, "the call to be counted")
    expect(answers).toEqual([{ kind: "scope" }])
    expect(reservedActsReport().callerProofs).toEqual({ scope: 1 })
  })
})

describe("proofs do not mix across requests on one persistent connection", () => {
  it("a long piece of work started by one request keeps its own proof while the next request, with another proof, arrives on the same socket", async () => {
    server.removeAllListeners("request")
    const seenLater: Array<{ kind: string }> = []
    let startWork!: () => void
    const second = new Promise<void>(r => (startWork = r))
    server.on(
      "request",
      withRequestProof((req, res) => {
        req.resume()
        const isFirst = req.url === "/first"
        if (isFirst) {
          // Answer at once, keep working: the work reads its proof later, after the second request began.
          void second.then(() => seenLater.push(currentCallerProof() as { kind: string }))
        }
        req.on("end", () => {
          res.writeHead(200)
          res.end("{}")
        })
      }),
    )
    const { Agent, request } = await import("node:http")
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const call = (path: string, headers: Record<string, string>): Promise<void> =>
      new Promise((resolve, reject) => {
        const r = request({ host: "127.0.0.1", port: port(), path, method: "GET", agent, headers }, res => {
          res.resume()
          res.on("end", resolve)
        })
        r.on("error", reject)
        r.end()
      })
    await call("/first", {})
    await call("/second", { "x-agentproto-caller-session-id": "someone" })
    startWork()
    await until(() => seenLater.length === 1, "the long work to read its proof")
    agent.destroy()
    expect(seenLater).toEqual([{ kind: "anonymous" }])
  })
})

describe("reserved acts on HTTP routes", () => {
  it("an HTTP write the table does not know is counted as unclassified, with the route template and never the identifier", async () => {
    await send("/widgets/abcdef123456/rename", { body: "{}" })
    await send("/widgets/abcdef123456/rename", { method: "GET" })
    await until(() => reservedActsReport().reservedActs.unclassified!.calls >= 1, "the call to be counted")
    const r = reservedActsReport().reservedActs.unclassified!
    expect(r.calls).toBe(1)
    expect(Object.keys(r.via)).toEqual(["POST /:id/:id/:id"])
    expect(JSON.stringify(reservedActsReport())).not.toContain("abcdef123456")
  })

  it("counts by proof, per route label, once answered without an error", async () => {
    await send("/permissions/abc", { body: "{}" })
    await send("/permissions/abc", { body: "{}", signFor: {} })
    await send("/permissions/abc", { body: "{}", headers: { "x-agentproto-caller-session-id": "someone" } })
    await send("/permissions/abc", { body: "boom" })
    await until(() => reservedActsReport().reservedActs.permission_answer!.calls >= 3, "the calls to be counted")
    const r = reservedActsReport().reservedActs.permission_answer!
    expect(r.calls).toBe(3)
    expect(r.byProof).toEqual({ anonymous: 1, operator: 1, claim: 1 })
    expect(r.wouldBeRefused).toBe(2)
    expect(r.via).toEqual({ "POST /permissions/:id": 3 })
  })

  it("counts a read of the same path as nothing, and /mcp requests by proof", async () => {
    await send("/permissions/abc", { method: "GET" })
    await send("/mcp", { body: "{}" })
    await until(() => reservedActsReport().callerProofs.anonymous === 1, "the call to be counted")
    expect(reservedActsReport().reservedActs.permission_answer!.calls).toBe(0)
    expect(reservedActsReport().callerProofs).toEqual({ anonymous: 1 })
  })

  it("the route table names the acts of the survey", () => {
    const at = (m: string, p: string) => httpReservedActOf(m, p)?.act
    expect(at("POST", "/approvals/a1/decision")).toBe("approval_card_decision")
    expect(at("POST", "/approvals/a1/decision/web")).toBe("approval_card_decision")
    expect(at("POST", "/permissions/p1")).toBe("permission_answer")
    expect(at("PATCH", "/config")).toBe("config_write")
    expect(at("POST", "/sessions/agent")).toBe("operator_launch")
    expect(at("POST", "/sessions")).toBe("operator_launch")
    for (const s of ["prompt", "kill", "restart", "interrupt", "handoff", "terminal/input"]) expect(at("POST", `/sessions/s1/${s}`)).toBe("session_drive")
    expect(at("DELETE", "/sessions/s1")).toBe("session_drive")
    for (const s of ["archive", "retire", "messages", "queue/q1/promote", "queue/q1/deliver"]) expect(at("POST", `/sessions/s1/${s}`)).toBe("session_drive")
    expect(at("DELETE", "/sessions/s1/queue/q1")).toBe("session_drive")
    for (const s of ["model", "effort", "posture", "prompt-policy"]) expect(at("POST", `/sessions/s1/${s}`)).toBe("config_write")
    expect(at("POST", "/approvals/a1/cancel")).toBe("approval_card_decision")
    expect(at("DELETE", "/tunnels/t1")).toBe("host_exec_and_auth")
    expect(at("DELETE", "/tunnels/t1/hostnames/h1")).toBe("host_exec_and_auth")
    expect(at("PUT", "/tunnels/provider")).toBe("host_exec_and_auth")
    expect(at("POST", "/something/new")).toBe("unclassified")
    expect(at("POST", "/auth/profiles")).toBe("host_exec_and_auth")
    expect(at("DELETE", "/cron/c1")).toBe("host_exec_and_auth")
    expect(at("GET", "/sessions")).toBe("local_read")
    expect(at("HEAD", "/sessions/s1/artifacts")).toBe("local_read")
    expect(at("OPTIONS", "/sessions")).toBeUndefined()
    // `/mcp` and `/tools` are judged per tool, not by route
    for (const [m, p] of [["POST", "/mcp"], ["GET", "/mcp/caller/s1"], ["POST", "/tools/session_list"], ["GET", "/tools"], ["GET", "/tools/jobs/j1"]] as const) expect(at(m, p), `${m} ${p}`).toBeUndefined()
    expect(HTTP_RESERVED_ROUTES.length).toBeGreaterThan(10)
  })
})
