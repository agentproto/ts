/** The setting that removes anonymous operator rights, act by act (AIP-46 rule 5). */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { callVerdict, refuseIf } from "../decision.js"
import { anonymousOperatorProblem, noteAnonymousOperatorChange, parseAnonymousOperator, refusedActs, resetAnonymousOperatorPolicy, anonymousOperatorSetting, type ConfigRead } from "../policy.js"
import { configureClaimClassifier } from "../counts.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { markScopedRequest, withRequestProof } from "../request.js"
import { currentCallerProof } from "../context.js"
import { refusalFor } from "../decision.js"
import { httpReservedActOf } from "../http-routes.js"
import { reservedActsReportFresh, resetReservedActCounts } from "../reserved-acts.js"
import { refusalCounts } from "../decision.js"

const DEFAULT = ["approval_card_decision", "permission_answer", "device_pairing"]
let home: string
let prev: string | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "op-refuse-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
})
afterEach(() => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  configureClaimClassifier(() => "unknown")
  rmSync(home, { recursive: true, force: true })
})

const writeSetting = (value: unknown): void =>
  writeFileSync(join(home, "config.json"), JSON.stringify({ defaults: { identity: value === undefined ? {} : { anonymousOperator: value } } }))

describe("the setting", () => {
  it("closes the default acts when the config or key is absent", async () => {
    expect([...(await refusedActs())]).toEqual(DEFAULT)
    expect(await anonymousOperatorSetting()).toEqual({ refuse: DEFAULT })
    expect([...parseAnonymousOperator(undefined).refused]).toEqual(DEFAULT)
  })

  it("respects an explicit value: \"allow\" refuses nothing, a list replaces the default", async () => {
    writeSetting("allow")
    expect([...(await refusedActs())]).toEqual([])
    expect(await anonymousOperatorSetting()).toBe("allow")
    noteAnonymousOperatorChange()
    writeSetting({ refuse: ["config_write"] })
    expect([...(await refusedActs())]).toEqual(["config_write"])
  })

  it("keeps the default on a broken file when no value was ever seen", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    writeFileSync(join(home, "config.json"), "{ broken")
    expect([...(await refusedActs())]).toEqual(DEFAULT)
    vi.restoreAllMocks()
  })

  it("applies the acts it understands, and reports the ones it does not", () => {
    const p = parseAnonymousOperator({ refuse: ["permission_answer", "bogus", "unclassified", 3] })
    expect([...p.refused]).toEqual(["permission_answer", "unclassified", "device_pairing"])
    expect(p.problems).toEqual(["2 unknown act(s) ignored"])
  })

  it("is read from the config file without a restart, and a value not fully understood never opens an act already refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    let t = 0
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeSetting({ refuse: ["config_write"] })
    expect([...(await refusedActs())]).toEqual(["config_write"])
    // each of these is read as a problem: the last valid act stays, the understood ones are added
    for (const bad of [42, {}, { refuse: "x" }, { refuse: ["permission_answr"] }, "refuse"]) {
      writeSetting(bad)
      expect([...(await refusedActs())]).toEqual(["config_write"])
      expect(anonymousOperatorProblem()).toBeTruthy()
    }
    writeSetting({ refuse: ["permission_answer", "bogus"] })
    expect([...(await refusedActs())].sort()).toEqual(["config_write", "permission_answer"])
    expect(anonymousOperatorProblem()).not.toContain("bogus")
    writeSetting(undefined)
    expect([...(await refusedActs())]).toEqual(DEFAULT)
    expect(anonymousOperatorProblem()).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("a real broken file, or one that cannot be read, keeps the last valid value; an absent file is no setting", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    let t = 0
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeSetting({ refuse: ["host_exec_and_auth"] })
    expect([...(await refusedActs())]).toEqual(["host_exec_and_auth", "device_pairing"])
    for (const broken of ["{ not json", "[]", "null", '{"defaults": "x"}', '{"defaults":{"identity":3}}']) {
      writeFileSync(join(home, "config.json"), broken)
      expect([...(await refusedActs())]).toEqual(["host_exec_and_auth", "device_pairing"])
      expect(anonymousOperatorProblem()).toBeTruthy()
    }
    rmSync(join(home, "config.json"))
    expect([...(await refusedActs())]).toEqual(DEFAULT)
    vi.restoreAllMocks()
  })

  it("a daemon that starts on a broken file or a value it cannot read still knows what was closed (state directory)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    let t = 0
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeSetting({ refuse: ["permission_answer", "config_write"] })
    await refusedActs()
    // a new daemon run: no memory, a broken file
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeFileSync(join(home, "config.json"), "{ broken")
    expect([...(await refusedActs())].sort()).toEqual(["config_write", "permission_answer"])
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeSetting({ refuse: "x" })
    expect([...(await refusedActs())].sort()).toEqual(["config_write", "permission_answer"])
    // and a plain operator opening clears it
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeSetting("allow")
    expect([...(await refusedActs())]).toEqual([])
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeFileSync(join(home, "config.json"), "{ broken")
    expect([...(await refusedActs())]).toEqual(DEFAULT)
    vi.restoreAllMocks()
  })

  it("a read that started before a change does not put the old value back", async () => {
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    let calls = 0
    const reads: ConfigRead[] = [{ state: "ok", value: { refuse: ["config_write"] } }, { state: "ok", value: "allow" }]
    resetAnonymousOperatorPolicy({
      read: async () => {
        const mine = reads[Math.min(calls++, 1)]!
        if (calls === 1) await gate
        return mine
      },
    })
    const first = refusedActs()
    noteAnonymousOperatorChange()
    const second = refusedActs()
    release()
    await first
    expect([...(await second)]).toEqual([])
    expect([...(await refusedActs())]).toEqual([])
  })
})

describe("one decision for the counter and the refusal", () => {
  it("refuses an anonymous, an invalid and an external claim; never a proven operator, session, scope or undelivered claim", () => {
    configureClaimClassifier(id => (id === "u" ? "undelivered" : "external"))
    expect(callVerdict({ kind: "anonymous" }).refuse).toBe(true)
    expect(callVerdict({ kind: "invalid", of: "operator-proof" }).refuse).toBe(true)
    expect(callVerdict({ kind: "claim", claimedSessionId: "x" }).refuse).toBe(true)
    expect(callVerdict({ kind: "claim", claimedSessionId: "u" })).toEqual({ refuse: false, claimClass: "undelivered" })
    for (const proof of [{ kind: "operator" }, { kind: "session", sessionId: "s" }, { kind: "scope" }] as const) {
      expect(refuseIf("config_write", proof)).toBeUndefined()
    }
    expect(refuseIf("config_write", { kind: "claim", claimedSessionId: "u" })).toBeUndefined()
    expect(refuseIf("config_write", { kind: "anonymous" })).toMatchObject({ error: "operator_proof_required", act: "config_write" })
    expect(refuseIf("unclassified", { kind: "anonymous" })).toMatchObject({ error: "operator_proof_required", act: "unclassified" })
    expect(refuseIf("local_read", { kind: "anonymous" })).toMatchObject({ act: "local_read" })
    expect(refusalCounts().config_write!.total).toBe(1)
  })
})

describe("HTTP routes", () => {
  let server: Server
  let reached: Array<{ path: string; bytes: number }>
  beforeEach(async () => {
    reached = []
    server = createServer(
      withRequestProof((req, res) => {
        void (async () => {
          let bytes = 0
          for await (const c of req) bytes += (c as Buffer).length
          reached.push({ path: req.url ?? "", bytes })
          res.writeHead(200)
          res.end("{}")
        })()
      }),
    )
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    writeSetting({ refuse: ["permission_answer", "approval_card_decision", "config_write"] })
  })
  afterEach(async () => {
    await new Promise<void>(r => server.close(() => r()))
  })
  const port = (): number => (server.address() as AddressInfo).port
  async function call(path: string, o: { method?: string; body?: string; signed?: boolean; headers?: Record<string, string> } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const method = o.method ?? "POST"
    const url = `http://127.0.0.1:${port()}${path}`
    const proof = o.signed ? operatorCredentialHeaders({ url, method, body: o.body, env: {} }) : {}
    const res = await fetch(url, { method, ...(o.body !== undefined ? { body: o.body } : {}), headers: { ...proof, ...(o.headers ?? {}) } })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} }
  }

  it("a bare call to a closed act gets a stable 403 and never reaches its route; the same signed call passes", async () => {
    const bare = await call("/permissions/abc", { body: '{"decision":"deny"}' })
    expect(bare.status).toBe(403)
    expect(bare.body).toMatchObject({ error: "operator_proof_required", act: "permission_answer" })
    expect(String(bare.body.message)).toContain("operator-credential status")
    expect(reached).toEqual([])
    const signed = await call("/permissions/abc", { body: '{"decision":"deny"}', signed: true })
    expect(signed.status).toBe(200)
    expect(reached).toEqual([{ path: "/permissions/abc", bytes: 19 }])
  })

  it("a signed body is delivered whole and in order, large or small; a body that does not match the proof is refused", async () => {
    const big = JSON.stringify({ pad: "x".repeat(300_000) })
    expect((await call("/permissions/big", { body: big, signed: true })).status).toBe(200)
    expect(reached).toEqual([{ path: "/permissions/big", bytes: big.length }])
    const url = `http://127.0.0.1:${port()}/permissions/other`
    const proofForOtherBody = operatorCredentialHeaders({ url, method: "POST", body: "{}", env: {} })
    const res = await fetch(url, { method: "POST", body: '{"decision":"allow"}', headers: proofForOtherBody })
    expect(res.status).toBe(403)
    await res.text()
    expect(reached).toHaveLength(1)
  })

  it("an act that is not closed, and every other route, are served exactly as before", async () => {
    expect((await call("/sessions/s1/prompt", { body: "{}" })).status).toBe(200)
    expect((await call("/health", { method: "GET" })).status).toBe(200)
    expect(reached.map(r => r.path)).toEqual(["/sessions/s1/prompt", "/health"])
  })

  it("a change of the setting applies to the next call", async () => {
    expect((await call("/sessions/s1/prompt", { body: "{}" })).status).toBe(200)
    writeSetting({ refuse: ["session_drive"] })
    noteAnonymousOperatorChange()
    expect((await call("/sessions/s1/prompt", { body: "{}" })).status).toBe(403)
  })

  it("approval decisions: the web-click route is refused without proof; a channel route and a link session keep working", async () => {
    expect((await call("/approvals/a1/decision", { body: "{}" })).status).toBe(403)
    expect((await call("/approvals/a1/decision/telegram", { body: "{}" })).status).toBe(200)
    expect((await call("/approvals/a1/cancel", { body: "{}" })).status).toBe(403)
    // a link session of another app or another approval (here: anything that is not the operator proof) opens nothing
    const link = { "x-agentproto-link-session": "valid-for-A", authorization: "Bearer valid-for-A" }
    for (const path of ["/approvals/B/decision", "/approvals/B/cancel", "/permissions/p1"]) {
      expect((await call(path, { body: "{}", headers: link })).status).toBe(403)
    }
    expect((await call("/approvals/a1/decision", { body: "{}", signed: true })).status).toBe(200)
  })

  it("counts real refusals per act next to the would-have-been-refused counts, and shows the setting", async () => {
    await call("/permissions/abc", { body: "{}" })
    await call("/permissions/abc", { body: "{}" })
    const report = await reservedActsReportFresh()
    expect(report.anonymousOperator).toEqual({ refuse: ["approval_card_decision", "permission_answer", "config_write"] })
    expect(report.anonymousOperatorProblem).toBeNull()
    expect(report.anonymousOperatorRefusals.permission_answer).toMatchObject({ total: 2, byProof: { anonymous: 2 } })
    expect(report.reservedActs.permission_answer!.wouldBeRefused).toBe(2)
  })

  it("a proof that cannot be valid is refused at once, without waiting for or keeping the body", async () => {
    const { connect } = await import("node:net")
    for (const header of ["garbage", "v1.1.00", `v1.${Math.floor(Date.now() / 1000) - 3600}.${"a".repeat(64)}`]) {
      const status = await new Promise<number>((resolve, reject) => {
        const sock = connect(port(), "127.0.0.1", () => {
          // headers announce a 30 MB body that is never sent
          sock.write(`POST /permissions/p HTTP/1.1\r\nHost: 127.0.0.1:${port()}\r\nContent-Length: 30000000\r\nx-agentproto-operator-credential: ${header}\r\n\r\n`)
        })
        let data = ""
        sock.on("data", c => {
          data += c
          const m = /^HTTP\/1\.1 (\d+)/.exec(data)
          if (m) {
            sock.destroy()
            resolve(Number(m[1]))
          }
        })
        sock.on("error", reject)
        setTimeout(() => reject(new Error("no answer: the daemon waited for the body")), 3000)
      })
      expect(status).toBe(403)
    }
    expect(reached).toEqual([])
  })

  it("a verified scope token is never refused: /mcp/orchestrator is judged per tool after the scope is marked, and no reserved route takes a scope", async () => {
    // the orchestrator endpoint is a /mcp path: no route gate, so no 403 before its handler
    expect(httpReservedActOf("POST", "/mcp/orchestrator")).toBeUndefined()
    let seen: string | undefined
    let refusal: unknown = "unset"
    const scoped = createServer(
      withRequestProof((req, res) => {
        markScopedRequest(req) // what handleOrchestratorMcp does once the token verified, before any tool runs
        void (async () => {
          for await (const _ of req) void _
          seen = currentCallerProof()?.kind
          refusal = await refusalFor("permission_answer", currentCallerProof())
          res.writeHead(200)
          res.end("{}")
        })()
      }),
    )
    await new Promise<void>(r => scoped.listen(0, "127.0.0.1", r))
    try {
      const p = (scoped.address() as AddressInfo).port
      const res = await fetch(`http://127.0.0.1:${p}/mcp/orchestrator`, { method: "POST", body: "{}" })
      expect(res.status).toBe(200)
      await res.text()
      expect(seen).toBe("scope")
      expect(refusal).toBeUndefined()
    } finally {
      await new Promise<void>(r => scoped.close(() => r()))
    }
    // and the scope token is verified in exactly one place, the /mcp/orchestrator handler
    const src = readFileSync(join(__dirname, "../../http/http-server.ts"), "utf8")
    expect(src.match(/opts\.verifyOrchestratorScope\(/g)).toHaveLength(1)
  })

  it("without any setting, the answering routes are closed and the other routes work as before", async () => {
    writeSetting(undefined)
    noteAnonymousOperatorChange()
    for (const p of ["/permissions/a", "/approvals/a/decision"]) expect((await call(p, { body: "{}" })).status).toBe(403)
    expect((await call("/sessions/s/prompt", { body: "{}" })).status).toBe(200)
    expect(readFileSync(join(home, "config.json"), "utf8")).not.toContain("refuse")
  })
})
