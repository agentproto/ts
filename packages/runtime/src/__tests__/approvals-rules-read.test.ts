/**
 * `GET /approvals/rules` and `GET /approvals/rules/preview`: the operator's read-only views of the sealed rules.
 * Real handler; the rules are the ones a test gives. Every name and value here is invented.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { handleApprovals, type ApprovalsHttpAuth } from "../approvals/http.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesSnapshot } from "../approvals/call-gate/rules-read.js"
import type { AppLinkApprovalRequest } from "../apps/link-gate.js"
import { runWithProof } from "../operator-proof/context.js"
import type { CallerProof } from "../operator-proof/caller.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

const block = { defaults: { "*": "ask" }, agents: { drafter: { rules: { "app:crm/send_mail": "deny" } } } }
const snapshot: RulesSnapshot = {
  loaded: { input: { sealed: parseRulesBlock(block), unsealed: { state: "absent" } }, sealMissing: false },
  seal: { state: "absent" },
} as unknown as RulesSnapshot
const auth = (over: Partial<ApprovalsHttpAuth> = {}): ApprovalsHttpAuth => ({ token: "t", webOrigins: [], rulesRead: { snapshot: async () => snapshot }, ...over })

let home: string
let engine: ApprovalsEngine
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-rules-read-"))
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: ["web_click"] })
})
afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

async function get(url: string, proof: CallerProof | undefined, headers: Record<string, string> = {}, a: ApprovalsHttpAuth = auth(), method = "GET") {
  const req = Readable.from([]) as unknown as IncomingMessage
  Object.assign(req, { method, url, headers, socket: { remoteAddress: "127.0.0.1" } })
  const out: { status?: number; body?: string } = {}
  const res = {
    writeHead(status: number) {
      out.status = status
      return res
    },
    setHeader() {},
    getHeader: () => undefined,
    end(text?: string) {
      out.body = text
    },
  }
  const run = () => handleApprovals(req, res as unknown as ServerResponse, url.split("?")[0]!, engine, a)
  await (proof ? runWithProof({ current: () => proof }, run) : run())
  return { status: out.status, json: (out.body ? JSON.parse(out.body) : undefined) as Record<string, any> }
}

const operator: CallerProof = { kind: "operator" }
const PREVIEW = "/approvals/rules/preview?agent=drafter&target=app%3Acrm%2Fsend_mail"

describe("the operator reads the rules", () => {
  it("lists the sealed rules, one row per rule", async () => {
    const r = await get("/approvals/rules", operator)
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(JSON.stringify(r.json)).toContain("app:crm/send_mail")
  })

  it("previews the verdict for an agent and a target, as the gate gives it", async () => {
    const r = await get(PREVIEW, operator)
    expect(r.status).toBe(200)
    expect(r.json.target).toBe("app:crm/send_mail")
    expect(r.json.preview.agent).toBe("operator:drafter")
    expect(r.json.preview.decision.kind).toBe("refuse")
    const other = await get("/approvals/rules/preview?agent=operator%3Aworker&target=app%3Acrm%2Fsend_mail", operator)
    expect(other.json.preview.decision.kind).not.toBe("refuse")
  })

  it("refuses a preview with no agent, no target, an unknown kind of agent name, or a bad toolInput", async () => {
    expect((await get("/approvals/rules/preview?agent=drafter", operator)).json.error).toBe("invalid_input")
    expect((await get("/approvals/rules/preview?target=x", operator)).json.error).toBe("invalid_input")
    expect((await get("/approvals/rules/preview?agent=a%20b!&target=x", operator)).json.error).toBe("invalid_agent")
    expect((await get(`${PREVIEW}&toolInput=%5B1%5D`, operator)).json.error).toBe("invalid_input")
    expect((await get(`${PREVIEW}&toolInput=${encodeURIComponent("x".repeat(5000))}`, operator)).json.error).toBe("invalid_input")
    expect((await get(`${PREVIEW}&toolInput=${encodeURIComponent('{"to":"a@b.invalid"}')}`, operator)).status).toBe(200)
  })

  it("answers only GET", async () => {
    expect((await get("/approvals/rules", operator, {}, auth(), "POST")).status).toBe(405)
  })
})

describe("nobody else reads them", () => {
  const callers: Array<[string, CallerProof | undefined]> = [
    ["a session", { kind: "session", sessionId: "sess_1" }],
    ["a scope", { kind: "scope" }],
    ["a claimed session", { kind: "claim", claimedSessionId: "sess_1" }],
    ["a paired device", { kind: "paired", origin: "paired:abc" }],
    ["an anonymous call", { kind: "anonymous" }],
    ["an invalid proof", { kind: "invalid", of: "operator-proof" }],
    ["a call with no proof at all", undefined],
  ]
  for (const [name, proof] of callers) {
    it(`refuses ${name}, on both routes`, async () => {
      for (const url of ["/approvals/rules", PREVIEW]) {
        const r = await get(url, proof)
        expect(r.status).toBe(403)
        expect(r.json.error).toBe("operator_proof_required")
      }
    })
  }

  it("refuses a call that carries an app call token, even with the operator's proof", async () => {
    const r = await get("/approvals/rules", operator, { [APP_CALL_TOKEN_HEADER]: "invented-app-token" })
    expect(r.status).toBe(403)
    expect(r.json.error).toBe("forbidden_app_caller")
  })

  it("refuses a link, even with the operator's proof: a link is never the operator", async () => {
    const link: AppLinkApprovalRequest = { action: "read", approvalId: "apr_missing", actorId: "owner", auth: { appId: "invented-app", claims: {} } }
    for (const url of ["/approvals/rules", PREVIEW]) {
      const r = await get(url, operator, {}, auth({ link }))
      expect(r.status).toBe(403)
      expect(JSON.stringify(r.json)).not.toContain("app:crm/send_mail")
    }
  })
})
