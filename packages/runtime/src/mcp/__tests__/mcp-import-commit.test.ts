/**
 * `POST /mcps/imports/commit`: the second half of the consent route. A proposal opens a personal card and
 * writes nothing; the commit consumes that one approval and, only after every check, writes one import.
 *
 * Red first: written against the proposal route on main, before `consent/commit.ts` exists.
 */

import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Server as McpProtocolServer } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { isOwnerPresence } from "../../approvals/owner-presence.js"
import { resolveApprovalSurfaces } from "../../approvals/surfaces.js"
import type { ApprovalsConfig } from "../../config/config.js"
import { createGateway } from "../../index.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../../operator-proof/client.js"
import type { CallerProof } from "../../operator-proof/caller.js"
import { runWithProof } from "../../operator-proof/context.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import type { McpConnectionConfig } from "../client-pool.js"
import { handleImportCommit, requireOwnerPresence } from "../consent/commit.js"
import { handleImportPropose, MCP_IMPORT_PROPOSE_PATH } from "../consent/propose.js"
import { consentSecretRef } from "../consent/secret-source.js"
import { readOnlyAllowTools } from "../library/read-only.js"
import { approvalTrustOptions, telegramApprovalSurfaces } from "../../reach/telegram-approval-surfaces.js"

const OWNER = "42"
const COMMIT_PATH = "/mcps/imports/commit"
const CARDS: ApprovalsConfig = {
  humanTelegramIds: [OWNER],
  telegramApprovalCards: true,
  permissionTelegramChatId: OWNER,
  permissionTelegramUserIds: [OWNER],
}

interface Tool { name: string; readOnlyHint?: boolean }

let dir: string
let home: string
let engine: ApprovalsEngine
let engines: ApprovalsEngine[]
let api: Server
let apiUrl: string
let proof: CallerProof
let program: string
let tools: Tool[]
let listerCalls: Array<{ config: McpConnectionConfig; label: string }>
let listerError: Error | undefined
let useDefaultLister: boolean
let secrets: Map<string, string>
let sent: Array<{ method: string; body: Record<string, any> }>
const spies: Array<{ mockRestore: () => void }> = []
const logs: string[] = []

const listen = (server: Server): Promise<string> =>
  new Promise(done => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)))

const importsFile = (): string => join(home, ".agentproto", "imported-mcps.json")

async function makeEngine(homeDir: string): Promise<ApprovalsEngine> {
  const approvals = { ...CARDS, mcpImportProposals: true } as ApprovalsConfig & { mcpImportProposals: boolean }
  const wiring = await resolveApprovalSurfaces(approvals, join(dir, "config.json"), [telegramApprovalSurfaces])
  const built = createApprovalsEngine({
    homeDir,
    sessionEvents: createSessionEventBus(),
    channels: wiring.channels,
    ...approvalTrustOptions({ ...wiring, botTokenReadable: () => true }),
  })
  engines.push(built)
  return built
}

async function setup(enabled = true): Promise<void> {
  const approvals = { ...CARDS, ...(enabled ? { mcpImportProposals: true } : {}) }
  await mkdir(join(home, ".agentproto"), { recursive: true })
  await writeFile(join(home, ".agentproto", "config.json"), JSON.stringify({ approvals }))
  engine = await makeEngine(join(dir, "approvals"))
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

beforeEach(async () => {
  home = process.env.HOME!
  dir = await mkdtemp(join(home, ".d5-commit-"))
  await rm(importsFile(), { force: true })
  engines = []
  listerCalls = []
  listerError = undefined
  useDefaultLister = false
  tools = []
  secrets = new Map()
  sent = []
  logs.length = 0
  spies.length = 0
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    spies.push(vi.spyOn(console, method).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" "))))
  }
  proof = { kind: "operator" }
  program = join(dir, "fake-mcp-server")
  await writeFile(program, "#!/bin/sh\nexit 0\n")
  await chmod(program, 0o755)
  api = createServer((req, res) => {
    void runWithProof({ current: () => proof }, async () => {
      try {
        if (req.url === MCP_IMPORT_PROPOSE_PATH) return await handleImportPropose(req, res, engine)
        if (req.url === COMMIT_PATH) {
          return await handleImportCommit(req, res, engine, {
            readConsentSecret: async (ref: string) => secrets.get(ref),
            ...(useDefaultLister
              ? {}
              : {
                  listTools: async (config: McpConnectionConfig, label: string) => {
                    listerCalls.push({ config, label })
                    if (listerError) throw listerError
                    return tools
                  },
                }),
          })
        }
        json(res, 404, { error: "not_found" })
      } catch (err) {
        json(res, 500, { error: "test_server_error", message: err instanceof Error ? err.message : String(err) })
      }
    })
  })
  apiUrl = await listen(api)
})

afterEach(async () => {
  for (const e of engines) e.dispose()
  spies.forEach(s => s.mockRestore())
  api?.close()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

const propose = async (body: unknown): Promise<{ status: number; body: Record<string, any> }> => {
  const res = await fetch(`${apiUrl}${MCP_IMPORT_PROPOSE_PATH}`, { method: "POST", body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

const commit = async (requestId: string): Promise<{ status: number; body: Record<string, any> }> =>
  commitRaw({ requestId })

const commitRaw = async (
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, any> }> => {
  const res = await fetch(`${apiUrl}${COMMIT_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

const approve = (requestId: string, actorId = OWNER) =>
  engine.decideByChannel(requestId, "approve", "telegram", { actorId, ipAddress: "test", userAgent: "vitest" } as never)

const deny = (requestId: string, actorId = OWNER) =>
  engine.decideByChannel(requestId, "deny", "telegram", { actorId, ipAddress: "test", userAgent: "vitest" } as never)

const readImports = async (): Promise<any[]> => JSON.parse(await readFile(importsFile(), "utf8")).imports

describe("D5 PR 2 — the commit", () => {
  it("P1 commits one approval exactly once and binds the import to the approved content", async () => {
    await setup()
    const { body } = await propose({ url: "https://mcp.example.com/mcp", alias: "once" })
    expect(body.contentHash).toMatch(/^[0-9a-f]{64}$/)
    // Before the owner answers there is no presence to spend.
    expect((await commit(body.requestId)).status).toBe(409)
    expect(existsSync(importsFile())).toBe(false)
    await approve(body.requestId)
    tools = [{ name: "search", readOnlyHint: true }]
    const first = await commit(body.requestId)
    expect(first.status).toBe(201)
    expect(first.body).toMatchObject({ importId: expect.any(String), alias: "once", contentHash: body.contentHash })
    const stored = await readImports()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      alias: "once",
      snapshot: { type: "http", url: "https://mcp.example.com/mcp" },
      programEnv: "declared",
    })
    expect((await stat(importsFile())).mode & 0o777).toBe(0o600)
    expect(engine.get(body.requestId)!.status).toBe("consumed")
    expect(engine.ownerPresence(body.requestId)).toBeUndefined()
    const before = await readFile(importsFile(), "utf8")
    const second = await commit(body.requestId)
    expect([second.status, second.body.error]).toEqual([409, "approval_already_consumed"])
    expect(await readFile(importsFile(), "utf8")).toBe(before)
  })

  it("P2 lets only the requesting caller commit; any other verified caller and an unproven one are told no", async () => {
    await setup()
    proof = { kind: "session", sessionId: "sess_asker" }
    const { body } = await propose({ url: "https://mcp.example.com/mcp", alias: "mine" })
    await approve(body.requestId)
    for (const caller of [
      { kind: "session", sessionId: "sess_other" },
      { kind: "operator" },
      { kind: "anonymous" },
      { kind: "claim", claimedSessionId: "sess_asker" },
      { kind: "paired", origin: "paired:x" },
      { kind: "app", appId: "a", sessionId: "sess_asker" },
    ] satisfies CallerProof[]) {
      proof = caller
      const r = await commit(body.requestId)
      expect(r.status, caller.kind).toBe(403)
      expect(["not_requester", "verified_caller_required"]).toContain(r.body.error)
      expect(typeof r.body.message).toBe("string")
    }
    expect(existsSync(importsFile())).toBe(false)
    expect(engine.get(body.requestId)!.status).toBe("approved")
    proof = { kind: "session", sessionId: "sess_asker" }
    tools = [{ name: "a" }]
    expect((await commit(body.requestId)).status).toBe(201)
  })

  it("P3 re-lists the tools from the server at commit, refuses when they differ, and keeps the declared read-only mention", async () => {
    await setup()
    const p1 = await propose({ url: "https://mcp.example.com/mcp", alias: "changed", allowTools: ["a", "b"] })
    await approve(p1.body.requestId)
    expect(listerCalls).toHaveLength(0)
    tools = [{ name: "a", readOnlyHint: true }, { name: "b", readOnlyHint: true }, { name: "c", readOnlyHint: true }]
    const mismatch = await commit(p1.body.requestId)
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error).toBe("tools_changed")
    expect(mismatch.body.message).toMatch(/propose a new card/i)
    expect(listerCalls).toHaveLength(1)
    expect(existsSync(importsFile())).toBe(false)

    const p2 = await propose({ url: "https://mcp.example.com/mcp", alias: "readonly", allowTools: ["a", "b"], readOnly: true })
    await approve(p2.body.requestId)
    tools = [{ name: "a", readOnlyHint: true }, { name: "b", readOnlyHint: false }]
    const ok = await commit(p2.body.requestId)
    expect(ok.status).toBe(201)
    const entry = (await readImports()).find(e => e.alias === "readonly")
    expect(entry.allowTools).toEqual(["a"])
  })

  it("P3 refuses a listed action named like a pattern in the non-read-only path, with the same refusal as the read-only path", async () => {
    await setup()
    const badName = "bad*"
    const { body } = await propose({ url: "https://mcp.example.com/mcp", alias: "pattern-name", allowTools: [badName] })
    await approve(body.requestId)
    tools = [{ name: badName, readOnlyHint: true }]
    const expected = (() => {
      try {
        readOnlyAllowTools(tools)
        return ""
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    })()
    expect(expected).toContain("pattern character")
    const r = await commit(body.requestId)
    expect([r.status, r.body.error]).toEqual([422, "invalid_tool_name"])
    expect(r.body.message).toBe(expected)
    expect(existsSync(importsFile())).toBe(false)
  })

  it("P3 refuses a tool list longer than the pagination bound instead of cutting it silently", async () => {
    await setup()
    const pageServer = createServer(async (req, res) => {
      const mcp = new McpProtocolServer({ name: "many-pages", version: "0" }, { capabilities: { tools: {} } })
      mcp.setRequestHandler(ListToolsRequestSchema, async (request: { params?: { cursor?: string } }) => {
        const page = Number(request.params?.cursor ?? "0")
        return {
          tools: [{ name: `tool_${page}`, description: "x", inputSchema: { type: "object" } }],
          ...(page < 50 ? { nextCursor: String(page + 1) } : {}),
        }
      })
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on("close", () => {
        void transport.close()
        void mcp.close()
      })
      await mcp.connect(transport)
      await transport.handleRequest(req, res)
    })
    const pageUrl = `${await listen(pageServer)}/mcp`
    try {
      const { body } = await propose({ url: pageUrl, alias: "too-many" })
      await approve(body.requestId)
      useDefaultLister = true
      const r = await commit(body.requestId)
      expect([r.status, r.body.error]).toEqual([422, "tools_too_long"])
      expect(r.body.message).toMatch(/too long to be approved/i)
      expect(existsSync(importsFile())).toBe(false)
      expect(engine.get(body.requestId)!.status).toBe("consumed")
    } finally {
      pageServer.closeAllConnections?.()
      await new Promise<void>(done => pageServer.close(() => done()))
    }
  }, 20_000)

  it("P4 re-checks alias collision at commit and never replaces an import in silence", async () => {
    await setup()
    const { body } = await propose({ url: "https://mcp.example.com/mcp", alias: "Taken" })
    await approve(body.requestId)
    const stored = JSON.stringify({
      version: 1,
      imports: [{ id: "manual:Taken", alias: "Taken", addedAt: "2027-01-01T00:00:00Z", snapshot: { id: "manual:Taken", source: "workspace", scope: "manual", name: "Taken", type: "http", url: "https://old.example/mcp" } }],
    })
    await writeFile(importsFile(), stored)
    tools = [{ name: "a" }]
    const r = await commit(body.requestId)
    expect([r.status, r.body.error]).toEqual([409, "alias_taken"])
    expect(r.body.message).toContain("alias")
    expect(await readFile(importsFile(), "utf8")).toBe(stored)
  })

  it("P5 reads secrets only from the request's namespace, refuses the whole import when one is missing, and never leaks a value", async () => {
    await setup()
    const secret = "d5-fixture-secret-value-never-shown"
    const second = "d5-fixture-second-secret-never-shown"
    const p1 = await propose({ url: "https://mcp.example.com/mcp", alias: "secrets", headerNames: ["X-One", "X-Two"] })
    await approve(p1.body.requestId)
    secrets.set(consentSecretRef(p1.body.requestId, "X-One"), secret)
    // A value under another request's namespace is not read either.
    secrets.set(consentSecretRef("appr_other", "X-Two"), second)
    tools = [{ name: "a" }]
    const missing = await commit(p1.body.requestId)
    expect(missing.status).toBe(409)
    expect(missing.body.error).toBe("secret_missing")
    expect(missing.body.message).toContain("X-Two")
    expect(JSON.stringify(missing.body)).not.toContain(secret)
    expect(JSON.stringify(missing.body)).not.toContain(second)
    expect(listerCalls).toHaveLength(0)
    expect(existsSync(importsFile())).toBe(false)

    const p2 = await propose({ url: "https://mcp.example.com/mcp", alias: "secrets-ok", headerNames: ["X-One", "X-Two"] })
    await approve(p2.body.requestId)
    secrets.set(consentSecretRef(p2.body.requestId, "X-One"), secret)
    secrets.set(consentSecretRef(p2.body.requestId, "X-Two"), second)
    tools = [{ name: "a" }]
    const ok = await commit(p2.body.requestId)
    expect(ok.status).toBe(201)
    expect(listerCalls[0]!.config.headers).toEqual({ "X-One": secret, "X-Two": second })
    const raw = await readFile(importsFile(), "utf8")
    expect(raw).not.toContain(secret)
    expect(raw).not.toContain(second)
    const entry = (await readImports()).find(e => e.alias === "secrets-ok")
    expect(entry.secretRefs.headers).toEqual({
      "X-One": consentSecretRef(p2.body.requestId, "X-One"),
      "X-Two": consentSecretRef(p2.body.requestId, "X-Two"),
    })
    expect(entry.snapshot.headers).toEqual({ "X-One": "<secretRef>", "X-Two": "<secretRef>" })
    for (const text of [JSON.stringify(sent), ...logs, raw]) {
      expect(text).not.toContain(secret)
      expect(text).not.toContain(second)
    }

    // A value named in the daemon's environment is still not a right for the import.
    const envSecret = "d5-fixture-env-secret-never-shown"
    vi.stubEnv("D5_COMMIT_ENV_SECRET", envSecret)
    const p3 = await propose({ command: program, alias: "envsecret", envNames: ["D5_COMMIT_ENV_SECRET"] })
    await approve(p3.body.requestId)
    const beforeEnvMissing = await readFile(importsFile(), "utf8")
    tools = [{ name: "a" }]
    const envMissing = await commit(p3.body.requestId)
    expect([envMissing.status, envMissing.body.error]).toEqual([409, "secret_missing"])
    expect(await readFile(importsFile(), "utf8")).toBe(beforeEnvMissing)
    expect(JSON.parse(beforeEnvMissing).imports.map((e: { alias: string }) => e.alias)).toEqual(["secrets-ok"])
    for (const text of [JSON.stringify(envMissing.body), ...logs]) expect(text).not.toContain(envSecret)
  })

  it("P5 a missing secret refuses without spending the approval; once provided, the same approval commits once", async () => {
    await setup()
    const secret = "d5-fixture-retry-secret-never-shown"
    const { body } = await propose({ url: "https://mcp.example.com/mcp", alias: "retry-secret", headerNames: ["X-Token"] })
    await approve(body.requestId)
    tools = [{ name: "a" }]
    const missing = await commit(body.requestId)
    expect([missing.status, missing.body.error]).toEqual([409, "secret_missing"])
    expect(engine.get(body.requestId)!.status).toBe("approved")
    expect(engine.ownerPresence(body.requestId)).toBeDefined()
    expect(existsSync(importsFile())).toBe(false)
    expect(listerCalls).toHaveLength(0)

    secrets.set(consentSecretRef(body.requestId, "X-Token"), secret)
    const ok = await commit(body.requestId)
    expect(ok.status).toBe(201)
    expect(engine.get(body.requestId)!.status).toBe("consumed")
    expect((await readImports()).map(e => e.alias)).toEqual(["retry-secret"])
    expect(listerCalls).toHaveLength(1)
    const again = await commit(body.requestId)
    expect([again.status, again.body.error]).toEqual([409, "approval_already_consumed"])
    expect((await readImports()).map(e => e.alias)).toEqual(["retry-secret"])
  })

  it("P5 redacts a secret value from a failed server probe, never showing or logging it", async () => {
    await setup()
    const secret = "d5-fixture-probe-secret-never-shown"
    const { body } = await propose({ url: "https://mcp.example.com/mcp", alias: "probe-fail", headerNames: ["X-Token"] })
    await approve(body.requestId)
    secrets.set(consentSecretRef(body.requestId, "X-Token"), secret)
    listerError = new Error(`upstream said: ${secret}`)
    const r = await commit(body.requestId)
    expect(r.status).toBe(502)
    expect(r.body.error).toBe("server_unreachable")
    expect(JSON.stringify(r.body)).not.toContain(secret)
    expect(r.body.message).not.toContain(secret)
    expect(logs.join("\n")).not.toContain(secret)
    expect(existsSync(importsFile())).toBe(false)
  })

  it("P6 refuses a stored value holding a ${NAME} placeholder for a session's proposal and never expands it", async () => {
    await setup()
    vi.stubEnv("D5_COMMIT_OTHER", "d5-expanded-never")
    proof = { kind: "session", sessionId: "sess_placeholder" }
    const { body } = await propose({ url: "https://mcp.example.com/mcp", alias: "placeholder", headerNames: ["X-Token"] })
    await approve(body.requestId)
    secrets.set(consentSecretRef(body.requestId, "X-Token"), "prefix-${D5_COMMIT_OTHER}-suffix")
    tools = [{ name: "a" }]
    const r = await commit(body.requestId)
    expect(r.status).toBe(400)
    expect(r.body.error).toBe("secret_placeholder")
    expect(r.body.message).toContain("X-Token")
    expect(JSON.stringify(r.body)).not.toContain("prefix-${D5_COMMIT_OTHER}-suffix")
    expect(JSON.stringify(r.body)).not.toContain("d5-expanded-never")
    expect(listerCalls).toHaveLength(0)
    expect(existsSync(importsFile())).toBe(false)
    expect(engine.get(body.requestId)!.status).toBe("approved")
  })

  it("P7 freezes the absolute command path in the approved content and refuses a command longer than 500 characters without cutting the card", async () => {
    await setup()
    const deep = join(dir, ...Array.from({ length: 12 }, (_, i) => `d${i}`.padEnd(42, "x")))
    await mkdir(deep, { recursive: true })
    const longProgram = join(deep, "mcp-server")
    expect(longProgram.length).toBeGreaterThan(500)
    await writeFile(longProgram, "#!/bin/sh\n")
    await chmod(longProgram, 0o755)
    const long = await propose({ command: longProgram, alias: "long" })
    expect([long.status, long.body.error]).toEqual([400, "command_too_long"])
    expect(engine.list()).toHaveLength(0)
    expect(sent).toHaveLength(0)

    vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`)
    const { body } = await propose({ command: "fake-mcp-server", alias: "bare" })
    await approve(body.requestId)
    tools = [{ name: "a" }]
    const ok = await commit(body.requestId)
    expect(ok.status).toBe(201)
    const entry = (await readImports()).find(e => e.alias === "bare")
    expect(entry.snapshot.command).toBe(program)
  })

  it("P8 needs the engine's owner presence: a clone, a body field, a header or a restarted engine cannot replace it", async () => {
    await setup()
    const { body } = await propose({ url: "https://mcp.example.com/mcp", alias: "presence" })
    const pending = await commit(body.requestId)
    expect([pending.status, pending.body.error]).toEqual([409, "approval_pending"])
    expect(engine.ownerPresence(body.requestId)).toBeUndefined()
    // Only the owner in person can decide it.
    await expect(approve(body.requestId, "43")).rejects.toMatchObject({ code: "personal_only" })
    await approve(body.requestId)
    const presence = engine.ownerPresence(body.requestId)!
    expect(isOwnerPresence(presence)).toBe(true)
    expect(isOwnerPresence({ ...presence })).toBe(false)
    expect(isOwnerPresence(JSON.parse(JSON.stringify({ requestId: body.requestId })))).toBe(false)
    expect(isOwnerPresence(true)).toBe(false)

    const forged = await commitRaw({ requestId: body.requestId, ownerPresence: true }, { "x-owner-presence": "true" })
    expect(forged.status).toBe(400)
    expect(forged.body.error).toBe("unknown_field")
    expect(engine.get(body.requestId)!.status).toBe("approved")
    expect(existsSync(importsFile())).toBe(false)

    // Even a module caller holding the record cannot fabricate the presence object.
    const record = engine.get(body.requestId)!
    const lookalike = { requestId: body.requestId, payloadHash: record.payloadHash, decidedAt: new Date().toISOString(), expiresAt: undefined }
    expect(() => requireOwnerPresence(lookalike, record)).toThrowError(/owner's presence/)
    expect(() => requireOwnerPresence({ ...presence }, record)).toThrowError(/owner's presence/)
    expect(() => requireOwnerPresence(true, record)).toThrowError(/owner's presence/)
    expect(() => requireOwnerPresence(undefined, record)).toThrowError(/owner's presence/)
    expect(requireOwnerPresence(presence, record)).toBe(presence)

    // Records survive on disk, the engine-issued in-memory presence does not.
    const restarted = await makeEngine(join(dir, "approvals"))
    expect(restarted.get(body.requestId)!.status).toBe("approved")
    expect(restarted.ownerPresence(body.requestId)).toBeUndefined()
    engine = restarted
    tools = [{ name: "a" }]
    const afterRestart = await commit(body.requestId)
    expect(afterRestart.status).toBe(403)
    expect(afterRestart.body.error).toBe("owner_presence_required")
    expect(existsSync(importsFile())).toBe(false)
    expect(listerCalls).toHaveLength(0)

    engine = engines[0]!
    tools = [{ name: "a" }]
    expect((await commit(body.requestId)).status).toBe(201)
  })

  it("P9 writes imported-mcps.json only at commit, by the daemon, after every check, and the route shares the proposal's off switch", async () => {
    await setup(false)
    expect((await commit("apr_missing")).body.error).toBe("mcp_import_proposals_disabled")
    const disabled = await propose({ url: "https://mcp.example.com/mcp", alias: "off" })
    expect(disabled.body.error).toBe("mcp_import_proposals_disabled")
    expect(existsSync(importsFile())).toBe(false)

    await setup(true)
    const first = await propose({ url: "https://mcp.example.com/mcp", alias: "only-at-commit" })
    expect(existsSync(importsFile())).toBe(false)
    await approve(first.body.requestId)
    expect(existsSync(importsFile())).toBe(false)
    listerError = new Error("no server")
    const failed = await commit(first.body.requestId)
    expect(failed.status).toBe(502)
    expect(existsSync(importsFile())).toBe(false)
    expect(await readdir(join(home, ".agentproto"))).not.toContain("imported-mcps.json")

    const second = await propose({ url: "https://mcp.example.com/mcp", alias: "written" })
    await approve(second.body.requestId)
    listerError = undefined
    tools = [{ name: "a" }]
    expect((await commit(second.body.requestId)).status).toBe(201)
    expect((await readImports()).map(e => e.alias)).toEqual(["written"])
  })
})

describe("the commit route on a real gateway", () => {
  it("is wired with the daemon's own caller proof and refuses an anonymous or unproven call", async () => {
    await mkdir(join(home, ".agentproto"), { recursive: true })
    await writeFile(join(home, ".agentproto", "config.json"), JSON.stringify({ approvals: { ...CARDS, mcpImportProposals: true } }))
    ensureOperatorCredentialFile()
    const workspace = await mkdtemp(join(home, `.d5-gw-${randomUUID().slice(0, 8)}-`))
    const probe = createServer()
    const port = Number(new URL(await listen(probe)).port)
    await new Promise(done => probe.close(done))
    const gw = await createGateway({ workspace, specs: [], port, boot: false, persist: false, token: "d5-commit-token" })
    try {
      const url = `${gw.url}${COMMIT_PATH}`
      const body = JSON.stringify({ requestId: "apr_missing" })
      const ask = async (headers: Record<string, string>) => {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })
        return [res.status, ((await res.json()) as { error?: string }).error]
      }
      const bearer = { authorization: "Bearer d5-commit-token" }
      expect(await ask({})).toEqual([401, "sessions_unauthorized"])
      expect(await ask(bearer)).toEqual([403, "verified_caller_required"])
      const operator = await ask({ ...bearer, ...operatorCredentialHeaders({ url, method: "POST", body, env: {} }) })
      expect(["approval_not_found", "approvals_unavailable"]).toContain(operator[1])
    } finally {
      await gw.stop().catch(() => {})
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
