/**
 * `GET /approvals/rules` through the real daemon server, with the real sessions registry and held prompts, in a temporary home.
 * Every value is invented.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { createHumanProof } from "../approvals/rules/human-proof.js"
import { sealRules } from "../approvals/rules/seal.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../operator-proof/client.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"


let home: string
let engine: ApprovalsEngine
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-rules-read-server-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  engine?.dispose()
  rmSync(home, { recursive: true, force: true })
})

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

const conversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id })
const heartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })

const BEARER = "test-operator-bearer"
/** The operator's own proof for one request: the credential file of the temporary home, signed for this very URL. */
const proofFor = (url: string): Record<string, string> => {
  ensureOperatorCredentialFile()
  return operatorCredentialHeaders({ url, env: {} })
}
const PREVIEW = "/approvals/rules/preview?agent=drafter&target=app%3Acrm%2Fsend_mail"

async function withServer(fn: (base: string, registry: SessionsRegistry) => Promise<void>, over: { bearer?: boolean; appLinkKeyPath?: string; engineDir?: string } = {}): Promise<void> {
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "sessions") })
  engine = createApprovalsEngine({ homeDir: over.engineDir ?? join(home, "approvals"), sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: over.bearer ? { mode: "bearer", token: BEARER } : { mode: "none" },
    ...(over.appLinkKeyPath ? { appLinkKeyPath: over.appLinkKeyPath } : {}),
    token: "test-daemon-token",
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: conversations(),
    events: createRuntimeEvents(),
    heartbeat: heartbeat(),
    sessions: registry,
    meta: { workspace: process.cwd(), registered: [] },
    approvals: engine,
    approvalsWebOrigins: [],
  })
  try {
    await fn(`http://127.0.0.1:${port}`, registry)
  } finally {
    await http.stop()
    registry.shutdown()
  }
}

describe("the rules routes through the daemon server", () => {
  it("answers a call with no operator proof 403 on both routes, with or without an app call token or a foreign Origin", async () => {
    await withServer(async base => {
      for (const [url, headers] of [
        ["/approvals/rules", {}],
        ["/approvals/rules/preview?agent=drafter&target=app%3Acrm%2Fsend_mail", {}],
        ["/approvals/rules", { "x-agentproto-app-call": "anything" }],
        ["/approvals/rules", { origin: "https://elsewhere.example" }],
      ] as const) {
        const res = await fetch(`${base}${url}`, { headers })
        expect(res.status).toBe(403)
        expect(JSON.stringify(await res.json())).not.toContain("app:crm/send_mail")
      }
    })
  })

  it("does not take `rules` for an approval id: the id route is not served for it", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/approvals/rules`)
      expect(((await res.json()) as { error?: string }).error).not.toBe("approval_not_found")
    })
  })

  it("serves both routes with the operator's proof, and a preview that names a parameter badly is refused, never read as if it had no such parameter", async () => {
    await withServer(async base => {
      const rules = await fetch(`${base}/approvals/rules`, { headers: { ...proofFor(`${base}/approvals/rules`), authorization: `Bearer ${BEARER}` } })
      expect(rules.status).toBe(200)
      expect(((await rules.json()) as { ok?: boolean }).ok).toBe(true)
      const get = (path: string) => fetch(`${base}${path}`, { headers: { ...proofFor(`${base}${path}`), authorization: `Bearer ${BEARER}` } })
      const preview = await get(`${PREVIEW}&toolInput=${encodeURIComponent('{"to":"a@b.invalid"}')}`)
      expect(preview.status).toBe(200)
      expect(((await preview.json()) as { target?: string }).target).toBe("app:crm/send_mail")
      for (const bad of ["shell=yes", "shell=", "category="]) {
        const res = await get(`${PREVIEW}&${bad}`)
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error?: string }).error).toBe("invalid_input")
      }
      expect((await get(`${PREVIEW}&shell=false&matchString=&category=send`)).status).toBe(200)
    }, { bearer: true })
  })

  it("takes a toolInput of 4000 characters and refuses one of 4001", async () => {
    await withServer(async base => {
      const get = (path: string) => fetch(`${base}${path}`, { headers: { ...proofFor(`${base}${path}`), authorization: `Bearer ${BEARER}` } })
      const input = (n: number) => encodeURIComponent(JSON.stringify({ t: "x".repeat(n - '{"t":""}'.length) }))
      expect(JSON.stringify({ t: "x".repeat(4000 - '{"t":""}'.length) })).toHaveLength(4000)
      expect((await get(`${PREVIEW}&toolInput=${input(4000)}`)).status).toBe(200)
      const over = await get(`${PREVIEW}&toolInput=${input(4001)}`)
      expect(over.status).toBe(400)
      expect(((await over.json()) as { error?: string }).error).toBe("invalid_input")
    }, { bearer: true })
  })

  it("refuses a link-session token on both routes by the proof, even from the tunnel", async () => {
    const keyPath = join(home, "app_link_hmac")
    try {
      await withServer(async base => {
        const token = mintAppLinkSessionToken({ appId: "@acme/browser", claims: { approvalId: "apr_missing", telegramUserId: "4242" }, ttlMs: 60_000, keyPath }).token
        for (const url of ["/approvals/rules", PREVIEW]) {
          const res = await fetch(`${base}${url}`, { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "203.0.113.7" } })
          expect(res.status).toBeGreaterThanOrEqual(401)
          expect(res.status).toBeLessThan(500)
          expect(JSON.stringify(await res.json())).not.toContain("app:crm/send_mail")
        }
      }, { bearer: true, appLinkKeyPath: keyPath })
    } finally {
      resetAppLinkSigningKeyCacheForTests()
    }
  })

  it("reads the rules from the engine's own folder, not from the home's default one", async () => {
    const engineDir = join(home, "engine-only-approvals")
    mkdirSync(engineDir, { recursive: true })
    await sealRules(engineDir, { defaults: { "*": "ask" }, agents: { sealedhere: { rules: { "app:crm/only_in_engine": "deny" } } } } as never, createHumanProof({ channel: WEB_CLICK_CHANNEL, actor: "owner", decidedAt: new Date().toISOString() }))
    await withServer(async base => {
      const res = await fetch(`${base}/approvals/rules`, { headers: { ...proofFor(`${base}/approvals/rules`), authorization: `Bearer ${BEARER}` } })
      expect(res.status).toBe(200)
      expect(JSON.stringify(await res.json())).toContain("app:crm/only_in_engine")
    }, { bearer: true, engineDir })
    // The same server over the default folder, where nothing is sealed, does not show it.
    await withServer(async base => {
      const res = await fetch(`${base}/approvals/rules`, { headers: { ...proofFor(`${base}/approvals/rules`), authorization: `Bearer ${BEARER}` } })
      expect(JSON.stringify(await res.json())).not.toContain("app:crm/only_in_engine")
    }, { bearer: true })
  })
})
