/**
 * The Drive share relay, driven end to end: the real relay, modern client,
 * one-POST guard, approvals engine and proxy registry, against a local fake of
 * the Drive MCP endpoint. Only the owner's Telegram tap is stood in for, through
 * the same `applyReachAnswer` path a real tap takes.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { ownerProofFromHumans } from "../../approvals/owner-proof.js"
import { applyReachAnswer } from "../../reach/answer.js"
import { resolveAuthority } from "../../permissions/imported-call-gate.js"
import { toolDenyGrants } from "@agentproto/operator"
import { done, driveServer as fakeDriveServer, question, type Rpc, type Script } from "./drive-fake.js"
import { DRIVE_SHARE_DEFAULT_DEADLINE_MS, DriveShareRelay, type DriveShareAuthorityNow, type DriveShareRelayDeps } from "../input-required.js"
import { createDriveModernClient } from "../modern/drive-client.js"
import type { DriveShareBinding } from "../modern/drive-share.js"
import type { ShareNotice } from "../modern/share-notice.js"
import { IMPORTED_MCPS_PATH, type ImportedMcpEntry } from "../imports.js"
import { importShape, McpProxyRegistry } from "../proxy.js"
import { McpClientPool, PooledMcpClient } from "../client-pool.js"

const OWNER = "owner-1"
const CHANNEL = "telegram"
const ENDPOINT = "https://drivemcp.googleapis.com/mcp/v1" as const
const ORIGIN = "https://drivemcp.googleapis.com"
const ARGS = { fileId: "f1", emailAddress: "a@b.com", role: "reader" }
const RECONNECTED = "the account of this import was connected again while the service question was open; nothing was sent"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

const driveServer = (script: Script = {}) => fakeDriveServer(cleanups, script)

// ---- engine, relay and owner ------------------------------------------------

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "appr-drive-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function mkEngine(homeDir = tempDir()) {
  const engine = createApprovalsEngine({ homeDir, sessionEvents: createSessionEventBus(), channels: [CHANNEL], owner: ownerProofFromHumans([OWNER], CHANNEL) })
  cleanups.push(() => engine.dispose())
  return { engine, homeDir }
}

const entry = (over: Partial<ImportedMcpEntry> = {}) =>
  ({ id: "imp1", alias: "drive", addedAt: "2026-01-01T00:00:00.000Z", snapshot: { id: "imp1", source: "workspace", scope: "manual", name: "drive", type: "http", url: ENDPOINT }, resolve: "snapshot", auth: { type: "oauth" }, ...over }) as unknown as ImportedMcpEntry

const binding: DriveShareBinding = { importId: "imp1", endpoint: ENDPOINT }

function mkRelay(engine: ApprovalsEngine, url: string, over: Partial<DriveShareRelayDeps> = {}) {
  return new DriveShareRelay({
    approvals: engine,
    getEntry: async id => (id === "imp1" ? entry() : undefined),
    getOwner: async () => ({ ownerHumanIds: [OWNER], ownerProof: ownerProofFromHumans([OWNER], CHANNEL) }),
    getBinding: async () => binding,
    resolveAuthority: async () => ({ allow: true, wouldAsk: false, fingerprint: "fp" }),
    getOAuthOrigin: async () => ORIGIN,
    getLogin: async () => "login-1",
    tellOwner: async () => {},
    holdSend: () => () => {},
    getAccessToken: async () => "tok",
    endpoint: url,
    ...over,
  })
}

const share = (relay: DriveShareRelay, over: Partial<Parameters<DriveShareRelay["maybeHandle"]>[0]> = {}) =>
  relay.maybeHandle({ alias: "drive", entry: entry(), toolName: "share_file", args: { ...ARGS }, context: { callerSessionId: "sess1" }, ...over })

const cards = (engine: ApprovalsEngine) => engine.list().filter(r => r.kind === "mcp-input-required")

async function card(engine: ApprovalsEngine) {
  return vi.waitFor(() => {
    const pending = cards(engine).find(r => r.status === "pending")
    if (!pending) throw new Error("no pending card")
    return pending
  }, { timeout: 3_000, interval: 10 })
}

const decide = (engine: ApprovalsEngine, id: string, option: "approve" | "deny" = "approve") =>
  applyReachAnswer({ approvals: { engine } }, { channel: CHANNEL }, { dedupeKey: `approval:${id}`, option, actor: { kind: "chat-member", id: OWNER, verifiedBy: "telegram" } })

/** Open a card, answer it, return the call's outcome. */
async function answered(engine: ApprovalsEngine, pending: Promise<unknown>, option: "approve" | "deny" = "approve") {
  await decide(engine, (await card(engine)).id, option)
  return (await pending) as any
}

const everyFile = (dir: string): string =>
  readdirSync(dir).map(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? everyFile(path) : readFileSync(path, "utf8")
  }).join("\n")

describe("Drive share relay", () => {
  it("official_share_never_reaches_legacy_or_apps_dispatch", async () => {
    const drive = await driveServer()
    const realFetch = globalThis.fetch
    const legacy: string[] = []
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes("drivemcp.googleapis.com")) {
        legacy.push(url)
        throw new Error("no network in tests")
      }
      return realFetch(input, init)
    })
    const { engine } = mkEngine()
    const proxy = new McpProxyRegistry()
    cleanups.push(() => proxy.closeAll())
    mkdirSync(dirname(IMPORTED_MCPS_PATH()), { recursive: true })
    writeFileSync(IMPORTED_MCPS_PATH(), JSON.stringify({ version: 1, imports: [entry()] }))
    const attested = { callerSessionId: "sess1" }
    const refused = { ok: false, error: expect.stringContaining("nothing was sent") }

    // No relay installed (binding missing): refused, by alias and by import id.
    for (const name of ["drive", "imp1"]) {
      expect(await proxy.callTool(name, "share_file", ARGS, attested)).toMatchObject(refused)
    }
    proxy.setDriveShareRelay(mkRelay(engine, drive.url))
    // Generic HTTP without an attested session, and an owner opening.
    expect(await proxy.callTool("drive", "share_file", ARGS)).toMatchObject(refused)
    expect(await proxy.callTool("drive", "share_file", ARGS, { ownerOpening: "owner-opening:x" })).toMatchObject(refused)
    // The MCP Apps host, which holds its own connection.
    // Its connection shape is whatever the registry holds now.
    await proxy.ensureCurrent()
    const current = proxy.getEntryById("imp1")!
    const apps = await proxy.authorizeImport("imp1", "share_file", ARGS, attested, importShape(current))
    expect(apps).toMatchObject({ allow: false })
    // The pooled legacy client, whatever the spelling of the endpoint.
    for (const url of [ENDPOINT, "https://DRIVEMCP.googleapis.com:443/mcp/v1/"]) {
      const pooled = new PooledMcpClient("k", { type: "http", url }, "drive", async () => {
        legacy.push("opened")
        throw new Error("opened")
      })
      await expect(pooled.callTool("share_file", ARGS)).rejects.toThrow(/not available on this path/)
    }
    // A local refusal comes before any POST, discovery included.
    proxy.setCallGuard(async () => ({ allow: false, reason: "refused by rule; nothing was sent." }))
    expect(await proxy.callTool("drive", "share_file", ARGS, attested)).toMatchObject({ ok: false, error: "refused by rule; nothing was sent.", effect: "closed" })
    expect(drive.posts).toHaveLength(0)
    expect(legacy).toEqual([])

    // The attested path does go through the relay, after the guard.
    const guard = vi.fn(async () => ({ allow: true as const }))
    proxy.setCallGuard(guard)
    expect(await answered(engine, proxy.callTool("drive", "share_file", ARGS, attested))).toMatchObject({ ok: true })
    expect(guard).toHaveBeenCalledOnce()
    expect(drive.posts.map(p => p.method)).toEqual(["server/discover", "tools/call", "tools/call"])
    expect(legacy).toEqual([])

    // Failed discovery: nothing business leaves.
    const down = await driveServer({ discover: res => { res.writeHead(500); res.end("UPSTREAM_BODY"); return true } })
    proxy.setDriveShareRelay(mkRelay(engine, down.url))
    const failed = await proxy.callTool("drive", "share_file", ARGS, attested)
    expect(failed).toMatchObject(refused)
    expect(JSON.stringify(failed)).not.toContain("UPSTREAM_BODY")
    expect(down.calls()).toHaveLength(0)
    expect(legacy).toEqual([])

    // resources/read is outside the relay: a question there is refused explicitly, on both legacy clients.
    const asking = await legacyServer()
    writeFileSync(IMPORTED_MCPS_PATH(), JSON.stringify({ version: 1, imports: [entry(), entry({ id: "imp2", alias: "other", snapshot: { id: "imp2", source: "workspace", scope: "manual", name: "other", type: "http", url: asking.url } as any, auth: undefined })] }))
    expect(await proxy.readResource("other", "x://y")).toMatchObject({ ok: false, error: expect.stringContaining("input_required, which is not relayed") })
    const pool = new McpClientPool()
    cleanups.push(() => pool.closeAll())
    const pooled = pool.get({ type: "http", url: asking.url }, "other")
    await expect(pooled.readResource("x://y")).rejects.toThrow(/input_required, which is not relayed/)
    // A tool question from another import is not relayed either, and its state is not handed back.
    const tool = await proxy.callTool("other", "ping", {})
    expect(tool).toMatchObject({ ok: false, error: expect.stringMatching(/asked a question[\s\S]*cannot display[\s\S]*Do not retry/) })
    expect(JSON.stringify(tool)).not.toContain("OTHER_STATE")
    expect(cards(engine).filter(r => r.status === "pending")).toHaveLength(0)
  })

  it("accepts_only_share_arguments_that_fit_the_card", async () => {
    const drive = await driveServer()
    const { engine } = mkEngine()
    const relay = mkRelay(engine, drive.url)
    const bad = [
      { ...ARGS, sendNotificationEmail: true },
      { ...ARGS, role: "owner" },
      { ...ARGS, emailAddress: "not-an-address" },
      { ...ARGS, fileId: "f‮1" },
      { ...ARGS, fileId: "f​1" },
      { ...ARGS, fileId: "x".repeat(321) },
      { ...ARGS, expirationTime: "tomorrow" },
      { fileId: "f1", role: "reader" },
    ]
    for (const args of bad) expect(await share(relay, { args })).toMatchObject({ ok: false, effect: "closed" })
    expect(drive.posts).toHaveLength(0)
    expect(cards(engine)).toHaveLength(0)
    // The admitted shape is sent as given.
    const args = { ...ARGS, expirationTime: "2027-02-01T00:00:00Z" }
    await answered(engine, share(relay, { args }))
    expect(drive.calls()[0]!.params).toMatchObject({ name: "share_file", arguments: args })
  })

  it("accepts_google_form_with_or_without_persistent_choices", async () => {
    const { engine } = mkEngine()
    for (const choices of [["ALLOW_ONCE", "DENY_ONCE"], ["ALLOW_ONCE", "DENY_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_RESOURCE_ALWAYS", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_OWNER_ALWAYS"]]) {
      const drive = await driveServer({ first: () => question({ choices }) })
      expect(await answered(engine, share(mkRelay(engine, drive.url)))).toMatchObject({ ok: true })
      expect(drive.replays()[0]!.params!.inputResponses).toEqual({ approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } })
      // No state given, none replayed.
      expect(drive.replays()[0]!.params).not.toHaveProperty("requestState")
    }
    const before = cards(engine).length
    for (const over of [{ choices: ["ALLOW_ONCE", "DENY_ONCE", "ALLOW_EVERYTHING"] }, { choices: ["ALLOW_ONCE"] }, { key: "other" }]) {
      const drive = await driveServer({ first: () => question(over) })
      expect(await share(mkRelay(engine, drive.url))).toMatchObject({ ok: false, effect: "closed" })
      expect(drive.replays()).toHaveLength(0)
    }
    expect(cards(engine)).toHaveLength(before)
  })

  it("keeps_state_out_of_approvals_and_agent_outputs", async () => {
    const drive = await driveServer({
      first: () => question({ state: "OPAQUE_SECRET_STATE", message: "Share on https://evil.example.com/t?k=1 with @someone, ref 1234567890, evil.example.org/path" }),
    })
    const { engine, homeDir } = mkEngine()
    const pending = share(mkRelay(engine, drive.url))
    const record = await card(engine)
    expect(record.preview).toMatchObject({ serviceText: "Share on evil.example.com with , ref [number removed], evil.example.org" })
    const out = await answered(engine, pending)
    // The state is replayed to the service and appears nowhere else.
    expect(drive.replays()[0]!.params!.requestState).toBe("OPAQUE_SECRET_STATE")
    expect(JSON.stringify(out)).not.toContain("OPAQUE_SECRET_STATE")
    expect(everyFile(homeDir)).not.toContain("OPAQUE_SECRET_STATE")

    // Service text that reproduces the state is dropped; with nothing left to ask, no card opens.
    const echo = await driveServer({ first: () => question({ state: "ECHOED", message: "state is ECHOED" }) })
    expect(await share(mkRelay(engine, echo.url))).toMatchObject({ ok: false, effect: "closed" })
    expect(cards(engine)).toHaveLength(1)
  })

  it("refuses_a_state_that_is_not_text_before_any_card", async () => {
    const { engine } = mkEngine()
    for (const sse of [false, true]) {
      for (const state of [7, null, { a: 1 }, ["x"], true]) {
        const drive = await driveServer({ sse, first: () => ({ ...question(), requestState: state }) })
        const started = Date.now()
        expect(await share(mkRelay(engine, drive.url))).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("not text") })
        expect(Date.now() - started).toBeLessThan(3_000)
        expect(drive.replays()).toHaveLength(0)
      }
    }
    expect(cards(engine)).toHaveLength(0)
  })

  it("ends_at_the_default_deadline_when_no_timeout_is_configured", async () => {
    const { engine } = mkEngine()
    // The card carries the ten minutes when nothing is configured.
    expect(DRIVE_SHARE_DEFAULT_DEADLINE_MS).toBe(600_000)
    const drive = await driveServer()
    const opened = Date.now()
    const pending = share(mkRelay(engine, drive.url))
    const record = await card(engine)
    expect(Date.parse(record.expiresAt!) - opened).toBeGreaterThan(590_000)
    await decide(engine, record.id, "deny")
    await pending
    // And the wait ends there, both on the owner and on a service that never answers.
    const short = await driveServer()
    expect(await share(mkRelay(engine, short.url, { defaultDeadlineMs: 500 }))).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("expired") })
    expect(short.replays()).toHaveLength(0)
    const silent = await driveServer({ first: () => undefined })
    expect(await share(mkRelay(engine, silent.url, { defaultDeadlineMs: 500 }))).toMatchObject({ ok: false, effect: "unknown" })
    expect(silent.calls()).toHaveLength(1)
  })

  it("counts_an_unasked_completion_as_success_only_with_a_proof", async () => {
    const { engine } = mkEngine()
    const proofs = [
      { ...done, structuredContent: { permissionId: "perm-1" } },
      { ...done, structuredContent: { permission: { id: "perm-1" } } },
      { resultType: "complete", content: [{ type: "text", text: JSON.stringify({ permissionId: "perm-1" }) }] },
    ]
    for (const result of proofs) {
      const drive = await driveServer({ first: () => result })
      const out = (await share(mkRelay(engine, drive.url))) as any
      expect(out.ok).toBe(true)
      expect(JSON.stringify(out.result)).toContain("perm-1")
    }
    const without = [
      { resultType: "complete", content: [{ type: "text", text: "shared" }] },
      { ...done, structuredContent: { shareableLink: "https://elsewhere.example/x" } },
      { ...done, structuredContent: { permissionId: "" } },
      { ...done, isError: true, structuredContent: { permissionId: "perm-1" } },
    ]
    for (const result of without) {
      const drive = await driveServer({ first: () => result })
      expect(await share(mkRelay(engine, drive.url))).toMatchObject({ ok: false, effect: "unknown" })
      expect(drive.calls()).toHaveLength(1)
    }
    expect(cards(engine)).toHaveLength(0)
  })

  it("refuses_an_id_or_an_address_that_could_mislead_on_the_card", async () => {
    const drive = await driveServer()
    const { engine } = mkEngine()
    const relay = mkRelay(engine, drive.url, { defaultDeadlineMs: 500 })
    for (const emailAddress of ["a@gm\u0430il.com", "andr\u00e9@b.com", "a@b.com\u2800x.co"]) {
      expect(await share(relay, { args: { ...ARGS, emailAddress } })).toMatchObject({ ok: false, error: expect.stringContaining("plain ASCII") })
    }
    for (const fileId of ["f1" + " ".repeat(40) + "Person: other@b.com", "a\u3164b", "a/b"]) {
      expect(await share(relay, { args: { ...ARGS, fileId } })).toMatchObject({ ok: false, error: expect.stringContaining("letters, digits") })
    }
    expect(drive.posts).toHaveLength(0)
    expect(cards(engine)).toHaveLength(0)
  })

  it("does_not_count_an_empty_final_response_as_a_success", async () => {
    const drive = await driveServer({ second: () => ({ resultType: "complete", content: [] }) })
    const { engine } = mkEngine()
    const out = await answered(engine, share(mkRelay(engine, drive.url)))
    expect(out).toMatchObject({ ok: false, effect: "unknown", error: expect.stringContaining("in Drive") })
  })

  it("never_counts_a_refusal_in_words_as_a_success_in_either_round", async () => {
    const refusal = { type: "text", text: "Request was denied by policy." }
    const { engine } = mkEngine()
    for (const result of [{ resultType: "complete", content: [refusal] }, { ...done, content: [refusal] }]) {
      for (const round of ["first", "second"] as const) {
        const drive = await driveServer({ [round]: () => result })
        const pending = share(mkRelay(engine, drive.url))
        const out = round === "first" ? await pending : await answered(engine, pending)
        expect(out).toMatchObject({ ok: false, effect: "unknown", error: expect.stringContaining("in Drive") })
      }
    }
  })

  it("sends_first_calls_one_at_a_time_so_one_unasked_share_closes_the_rest", async () => {
    const { engine } = mkEngine()
    const drive = await driveServer({ first: async () => { await new Promise(r => setTimeout(r, 100)); return done } })
    const told: ShareNotice[] = []
    const relay = mkRelay(engine, drive.url, { tellOwner: async m => void told.push(m) })
    const outcomes = await Promise.all(Array.from({ length: 8 }, (_, i) => share(relay, { args: { ...ARGS, emailAddress: `p${i}@b.com` } })))
    expect(drive.calls()).toHaveLength(1)
    expect(outcomes.filter(o => o?.ok)).toHaveLength(1)
    for (const o of outcomes.filter(o => !o?.ok)) expect(o).toMatchObject({ effect: "closed", error: expect.stringContaining("until the daemon restarts") })
    expect(told).toHaveLength(1)

    // A card that waits for the owner holds no other call back.
    const asking = await driveServer()
    const open = mkRelay(engine, asking.url, { defaultDeadlineMs: 1_000 })
    const both = [share(open), share(open)]
    await vi.waitFor(() => expect(cards(engine).filter(c => c.status === "pending")).toHaveLength(2))
    await Promise.all(both)
  })

  it("closes_and_tells_the_owner_when_a_first_send_leaves_and_its_answer_is_never_read", async () => {
    const { engine } = mkEngine()
    for (const stop of ["cancelled", "deadline"] as const) {
      const drive = await driveServer({ first: async () => { await new Promise(r => setTimeout(r, 1_500)); return done } })
      const told: unknown[] = []
      const relay = mkRelay(engine, drive.url, { defaultDeadlineMs: stop === "deadline" ? 300 : 5_000, tellOwner: async n => void told.push(n) })
      const requester = new AbortController()
      const sent = share(relay, { detachSignal: requester.signal })
      await vi.waitFor(() => expect(drive.calls()).toHaveLength(1))
      if (stop === "cancelled") requester.abort()
      expect(await sent).toMatchObject({ ok: false, effect: "unknown" })
      const next = await share(relay, { args: { ...ARGS, emailAddress: "c@b.com" } })
      expect(next).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("outcome of an earlier share is unknown") })
      expect(next?.ok === false && next.error).not.toContain("went through")
      expect(drive.calls()).toHaveLength(1)
      expect(told).toEqual([{ ...ARGS, proven: false }])
    }
  })

  it("does_not_count_a_link_beside_an_error_as_a_success", async () => {
    const { engine } = mkEngine()
    const link = done.structuredContent
    const results = [
      { resultType: "complete", content: [], structuredContent: { ...link, error: "denied" } },
      { resultType: "complete", content: [{ type: "text", text: JSON.stringify({ error: { code: 403 } }) }], structuredContent: link },
      { resultType: "complete", content: [{ type: "text", text: JSON.stringify("Request was denied.") }], structuredContent: link },
    ]
    for (const result of results) {
      for (const round of ["first", "second"] as const) {
        const drive = await driveServer({ [round]: () => result })
        const pending = share(mkRelay(engine, drive.url))
        const out = round === "first" ? await pending : await answered(engine, pending)
        expect(out).toMatchObject({ ok: false, effect: "unknown" })
      }
    }
  })

  const answering = (status: number) => (res: import("node:http").ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end("{}")
    return undefined
  }

  it("stays_open_when_the_service_refuses_the_call", async () => {
    const { engine } = mkEngine()
    for (const status of [400, 401, 403, 404, 429]) {
      for (const round of ["first", "second"] as const) {
        const drive = await driveServer({ [round]: answering(status) })
        const told: unknown[] = []
        const relay = mkRelay(engine, drive.url, { tellOwner: async n => void told.push(n) })
        const call = async () => (round === "first" ? await share(relay) : await answered(engine, share(relay)))
        const refused = { ok: false, effect: "closed", error: expect.stringContaining(`refused ${round === "first" ? "share_file" : "the confirmation"} (HTTP ${status})`) }
        expect(await call()).toMatchObject(refused)
        // The next call reaches the service again.
        expect(await call()).toMatchObject(refused)
        expect(drive.calls()).toHaveLength(round === "first" ? 2 : 4)
        expect(told).toHaveLength(0)
      }
    }
  })

  it("closes_when_a_server_error_or_a_cut_connection_leaves_the_outcome_unknown", async () => {
    const { engine } = mkEngine()
    const cut = (res: import("node:http").ServerResponse) => { res.destroy(); return undefined }
    for (const first of [answering(500), answering(502), answering(503), cut]) {
      const drive = await driveServer({ first })
      const told: unknown[] = []
      const relay = mkRelay(engine, drive.url, { tellOwner: async n => void told.push(n) })
      expect(await share(relay)).toMatchObject({ ok: false, effect: "unknown" })
      expect(await share(relay)).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("is unknown") })
      expect(drive.calls()).toHaveLength(1)
      expect(told).toHaveLength(1)
    }
  })

  it("accepts_only_the_plain_form_of_an_address", async () => {
    const drive = await driveServer()
    const { engine } = mkEngine()
    const relay = mkRelay(engine, drive.url, { defaultDeadlineMs: 500 })
    for (const char of ["?", "=", "#", "%"]) {
      expect(await share(relay, { args: { ...ARGS, emailAddress: `a${char}x@b.com` } })).toMatchObject({ ok: false, error: expect.stringContaining("plain ASCII") })
    }
    expect(drive.posts).toHaveLength(0)
    await answered(engine, share(mkRelay(engine, drive.url), { args: { ...ARGS, emailAddress: "First.Last_1+tag@sub-1.example.com" } }))
    expect(drive.calls()[0]!.params!.arguments).toMatchObject({ emailAddress: "First.Last_1+tag@sub-1.example.com" })
  })

  it("consumes_one_personal_decision_for_one_post", async () => {
    const drive = await driveServer()
    const { engine } = mkEngine()
    const pending = share(mkRelay(engine, drive.url))
    const record = await card(engine)
    expect(record).toMatchObject({ personal: true, channels: ["telegram"] })
    await Promise.allSettled([decide(engine, record.id), decide(engine, record.id)])
    expect(await pending).toMatchObject({ ok: true })
    expect(drive.replays()).toHaveLength(1)
    expect(engine.get(record.id)?.status).toBe("consumed")
    expect(engine.getPayload(record.id)).toMatchObject({ argsHash: expect.stringMatching(/^[0-9a-f]{64}$/) })

    // A refusal sends no confirmation.
    const refusedDrive = await driveServer()
    const refused = await answered(engine, share(mkRelay(engine, refusedDrive.url)), "deny")
    expect(refused).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("no confirmation response was sent") })
    expect(refusedDrive.replays()).toHaveLength(0)
  })

  it("refuses_late_decision_after_cancel_expiry_or_restart", async () => {
    const drive = await driveServer()
    const { engine, homeDir } = mkEngine()
    const late = async (id: string, target: ApprovalsEngine = engine) => {
      expect(await decide(target, id)).toMatchObject({ ok: false })
      expect(target.get(id)?.status).not.toBe("approved")
    }
    // The requester cancels: the card is withdrawn before the abort returns.
    const requester = new AbortController()
    const cancelled = share(mkRelay(engine, drive.url), { context: { callerSessionId: "sess1", signal: requester.signal } })
    const first = await card(engine)
    requester.abort()
    expect(engine.get(first.id)?.status).toBe("cancelled")
    await late(first.id)
    expect(await cancelled).toMatchObject({ ok: false, effect: "closed" })
    // The detached job's signal.
    const job = new AbortController()
    const detached = share(mkRelay(engine, drive.url), { detachSignal: job.signal })
    const second = await card(engine)
    job.abort()
    await late(second.id)
    await detached
    // The registry closes.
    const closing = mkRelay(engine, drive.url)
    const shut = share(closing)
    const third = await card(engine)
    closing.close()
    await late(third.id)
    await shut
    // The call's own timeout ends before the ten minutes.
    const expired = share(mkRelay(engine, drive.url), { callTimeoutMs: 400 })
    const fourth = await card(engine)
    expect(await expired).toMatchObject({ ok: false, error: expect.stringContaining("expired") })
    await late(fourth.id)
    expect(drive.replays()).toHaveLength(0)
    // A restart: the card left pending on disk is cancelled by the next engine.
    const alive = new AbortController()
    const left = share(mkRelay(engine, drive.url), { context: { callerSessionId: "sess1", signal: alive.signal } })
    const fifth = await card(engine)
    const restarted = mkEngine(homeDir).engine
    expect(restarted.get(fifth.id)?.status).toBe("cancelled")
    await late(fifth.id, restarted)
    alive.abort()
    await left
  })

  it("closes_when_the_account_is_reconnected_during_the_wait", async () => {
    const drive = await driveServer()
    const { engine } = mkEngine()
    const proxy = new McpProxyRegistry()
    cleanups.push(() => proxy.closeAll())
    mkdirSync(dirname(IMPORTED_MCPS_PATH()), { recursive: true })
    writeFileSync(IMPORTED_MCPS_PATH(), JSON.stringify({ version: 1, imports: [entry()] }))
    proxy.setDriveShareRelay(mkRelay(engine, drive.url))
    const pending = proxy.callTool("drive", "share_file", ARGS, { callerSessionId: "sess1" })
    const record = await card(engine)
    // The signal is given before `invalidate` awaits anything.
    const invalidating = proxy.invalidate("drive")
    expect(engine.get(record.id)?.status).toBe("cancelled")
    await invalidating
    expect(await pending).toEqual({ ok: false, answered: true, effect: "closed", error: RECONNECTED })
    expect(await decide(engine, record.id)).toMatchObject({ ok: false })
    expect(drive.replays()).toHaveLength(0)

    // A reconnect while the first POST is still in flight, before any card exists.
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const slow = await driveServer({ first: async () => { await held; return question() } })
    const relay = mkRelay(engine, slow.url)
    const early = share(relay)
    await vi.waitFor(() => expect(slow.calls()).toHaveLength(1))
    relay.onImportReconnected("imp1")
    release()
    expect(await early).toMatchObject({ ok: false })
    expect(cards(engine)).toHaveLength(1)
    expect(slow.replays()).toHaveLength(0)
  })

  it("rechecks_authority_at_the_network_boundary", async () => {
    const { engine } = mkEngine()
    const base: DriveShareAuthorityNow = { allow: true, wouldAsk: false, fingerprint: "fp" }
    const changes: Array<(state: { rules: DriveShareAuthorityNow | Error; origin?: string; bound: boolean; entry: ImportedMcpEntry; recheck: boolean }) => void> = [
      s => { s.rules = { ...base, allow: false } },
      s => { s.rules = new Error("unreadable") },
      s => { s.origin = "https://elsewhere.example" },
      s => { s.origin = undefined },
      s => { s.bound = false },
      s => { s.entry = entry({ allowTools: ["read_file"] }) },
      s => { s.recheck = false },
    ]
    for (const change of changes) {
      const drive = await driveServer()
      const state = { rules: base as DriveShareAuthorityNow | Error, origin: ORIGIN as string | undefined, bound: true, entry: entry(), recheck: true }
      const relay = mkRelay(engine, drive.url, {
        resolveAuthority: async () => { if (state.rules instanceof Error) throw state.rules; return state.rules },
        getOAuthOrigin: async () => state.origin,
        getBinding: async () => (state.bound ? binding : undefined),
        getEntry: async () => state.entry,
      })
      const pending = share(relay, { recheck: async () => { if (!state.recheck) throw new Error("access lost") } })
      const record = await card(engine)
      change(state)
      await decide(engine, record.id)
      expect(await pending).toMatchObject({ ok: false, effect: "closed" })
      expect(drive.replays()).toHaveLength(0)
    }

    // A change that still admits the call voids the decision and asks again.
    for (const next of [{ ...base, wouldAsk: true }, { ...base, fingerprint: "other" }]) {
      const again = await driveServer()
      let rules = base
      const pending = share(mkRelay(engine, again.url, { resolveAuthority: async () => rules }))
      const first = await card(engine)
      rules = next
      await decide(engine, first.id)
      const second = await vi.waitFor(async () => {
        const opened = await card(engine)
        expect(opened.id).not.toBe(first.id)
        return opened
      })
      expect(again.replays()).toHaveLength(0)
      expect(second.preview).toMatchObject({ act: expect.stringContaining("Shown again") })
      await decide(engine, second.id)
      expect(await pending).toMatchObject({ ok: true })
      expect(again.replays()).toHaveLength(1)
      expect([engine.get(first.id)?.status, engine.get(second.id)?.status]).toEqual(["approved", "consumed"])
    }

    // A change made while the token is refreshed is still seen: the checks come after it.
    const drive = await driveServer()
    let tokens = 0
    let rules = base
    const relay = mkRelay(engine, drive.url, {
      resolveAuthority: async () => rules,
      getAccessToken: async () => { if (++tokens === 2) rules = { ...base, allow: false }; return "tok" },
    })
    expect(await answered(engine, share(relay))).toMatchObject({ ok: false, effect: "closed" })
    expect(drive.replays()).toHaveLength(0)

    // The production reading of the rules: a pin, a deny grant and an unknown caller each change the answer.
    const registry = (grants?: unknown) => ({ get: (id: string) => (id === "sess1" ? { id, cwd: tempDir(), toolDenyGrants: grants } : undefined) }) as any
    const read = (over: Record<string, unknown> = {}) =>
      resolveAuthority({ alias: "drive", toolName: "share_file", callerSessionId: "sess1", workspace: tempDir(), registry: registry(), toolModes: {}, ...over })
    const open = await read()
    expect(open).toMatchObject({ allow: true, wouldAsk: false })
    const pinned = await read({ toolModes: { "drive/share_file": { mode: "approve" } } })
    expect(await read({ callerSessionId: "gone" })).toMatchObject({ allow: false })
    expect(pinned).toMatchObject({ allow: true, wouldAsk: true })
    expect(pinned.fingerprint).not.toBe(open.fingerprint)
    const grants = toolDenyGrants([{ kind: "mcp", server: "drive", deny: ["share_file"] }])
    expect(await read({ registry: registry(grants) })).toMatchObject({ allow: false })
    expect(await read({ actionGate: { peek: () => ({ verdict: "deny" }) } as any })).toMatchObject({ allow: false })
    // A gate that can only decide by writing its journal is not read at all.
    await expect(read({ actionGate: {} as any })).rejects.toThrow()
  })

  it("reads_the_rules_after_the_login_so_a_change_during_that_read_is_seen", async () => {
    const { engine } = mkEngine()
    const base: DriveShareAuthorityNow = { allow: true, wouldAsk: false, fingerprint: "fp" }
    for (const next of [{ ...base, allow: false }, { ...base, fingerprint: "other" }]) {
      const drive = await driveServer()
      let rules = base
      let logins = 0
      const relay = mkRelay(engine, drive.url, {
        resolveAuthority: async () => rules,
        // The second read of the login is the one made before the confirmation.
        getLogin: async () => { if (++logins === 2) rules = next; return "login-1" },
      })
      const pending = share(relay)
      const first = await card(engine)
      await decide(engine, first.id)
      if (next.allow) {
        const second = await vi.waitFor(async () => {
          const opened = await card(engine)
          expect(opened.id).not.toBe(first.id)
          return opened
        })
        expect(drive.replays()).toHaveLength(0)
        await decide(engine, second.id)
        expect(await pending).toMatchObject({ ok: true })
        expect(drive.replays()).toHaveLength(1)
      } else {
        expect(await pending).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("now refuse") })
        expect(drive.replays()).toHaveLength(0)
      }
    }
  })

  it("reports_unknown_without_retransmitting", async () => {
    const { engine } = mkEngine()
    const ends: Array<Script["second"]> = [
      res => { res.destroy(); return undefined },
      res => { res.writeHead(500); res.end("UPSTREAM_BODY"); return undefined },
      () => ({ resultType: "complete", isError: true, content: [{ type: "text", text: "UPSTREAM_BODY" }] }),
    ]
    for (const second of ends) {
      const drive = await driveServer({ second })
      const pending = share(mkRelay(engine, drive.url))
      const record = await card(engine)
      await decide(engine, record.id)
      const out = (await pending) as any
      expect(out).toMatchObject({ ok: false, effect: "unknown" })
      expect(out.error).toMatch(/check with the person[\s\S]*effect: "unknown"/)
      expect(out.error).not.toContain("UPSTREAM_BODY")
      expect(drive.replays()).toHaveLength(1)
      // Past the commit the card stays consumed.
      expect(engine.get(record.id)?.status).toBe("consumed")
    }
  })

  it("closes_on_repeated_question_or_unexpected_initial_completion", async () => {
    const { engine } = mkEngine()
    const again = await driveServer({ second: () => question({ state: "STATE_2" }) })
    expect(await answered(engine, share(mkRelay(engine, again.url)))).toMatchObject({ ok: false, effect: "unknown", error: expect.stringContaining("another question") })
    expect(cards(engine)).toHaveLength(1)
    expect(again.calls()).toHaveLength(2)

    const straight = await driveServer({ first: () => ({ resultType: "complete", content: [] }) })
    expect(await share(mkRelay(engine, straight.url))).toMatchObject({ ok: false, effect: "unknown", error: expect.stringContaining("without asking") })
    expect(straight.calls()).toHaveLength(1)
    expect(cards(engine)).toHaveLength(1)

    // The registry is bounded, and a full one refuses the newcomer without touching what it holds.
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const client = (() => ({ connect: () => held.then(() => { throw new Error("released") }), close: async () => {} })) as unknown as typeof createDriveModernClient
    const full = mkRelay(engine, "http://127.0.0.1:1", { createClient: client })
    const reserved = Array.from({ length: 1000 }, () => share(full))
    await new Promise(resolve => setImmediate(resolve))
    expect(await share(full)).toMatchObject({ ok: false, error: expect.stringContaining("full") })
    release()
    const outcomes = await Promise.all(reserved)
    expect(outcomes.every(o => o?.ok === false && !String(o.error).includes("full"))).toBe(true)
  })

  it("stops_a_share_when_a_fact_moves_while_another_is_read", async () => {
    const facts = ["binding", "import", "origin", "login", "rules"] as const
    const waits = ["recheck", "token", "getBinding", "getEntry", "getOAuthOrigin", "getLogin", "resolveAuthority"] as const
    const sent: string[] = []
    for (const during of waits) {
      for (const fact of facts) {
        const { engine } = mkEngine()
        const drive = await driveServer()
        let armed = false
        let moved = false
        // Each read answers with what held when it started; the fact moves while it is pending.
        const read = <T,>(wait: (typeof waits)[number], of: (typeof facts)[number] | undefined, before: T, after: T): T => {
          const value = of !== undefined && of === fact && moved ? after : before
          if (armed && wait === during) moved = true
          return value
        }
        const relay = mkRelay(engine, drive.url, {
          getBinding: async () => read("getBinding", "binding", binding as DriveShareBinding | undefined, undefined),
          getEntry: async () => read("getEntry", "import", entry() as ImportedMcpEntry | undefined, undefined),
          getOAuthOrigin: async () => read("getOAuthOrigin", "origin", ORIGIN as string, "https://elsewhere.example"),
          getLogin: async () => read("getLogin", "login", "login-1", "login-2"),
          resolveAuthority: async () => read("resolveAuthority", "rules", true, false) ? { allow: true, wouldAsk: false, fingerprint: "fp" } : { allow: false, wouldAsk: false, fingerprint: "fp" },
          getAccessToken: async () => read("token", undefined, "tok", "tok"),
        })
        const pending = share(relay, { recheck: async () => read("recheck", undefined, 0, 0) as unknown as void })
        const record = await card(engine)
        armed = true
        await decide(engine, record.id)
        const out = await pending
        expect(moved).toBe(true)
        if (drive.replays().length > 0) sent.push(`${fact} moved during ${during}`)
        else expect(out).toMatchObject({ ok: false, effect: "closed" })
      }
    }

    // The account is connected again inside the daemon while the rules are read.
    const { engine } = mkEngine()
    const drive = await driveServer()
    let armed = false
    const relay: DriveShareRelay = mkRelay(engine, drive.url, {
      resolveAuthority: async () => {
        if (armed) relay.onImportReconnected("imp1")
        return { allow: true, wouldAsk: false, fingerprint: "fp" }
      },
    })
    const pending = share(relay)
    const record = await card(engine)
    armed = true
    await decide(engine, record.id)
    expect(await pending).toMatchObject({ ok: false, effect: "closed" })
    if (drive.replays().length > 0) sent.push("reconnected during resolveAuthority")

    expect(sent).toEqual([])
  }, 60_000)

  // The rules are read when the card is opened, then twice per pass: before the last snapshot, and inside it.
  // So the second pass reads them on the fourth and the fifth call, and a fact that moves during the fourth
  // has landed after that pass read it.
  const lateFacts = ["binding", "import", "origin", "login"] as const
  it.each(lateFacts)("sees_%s_change_made_while_the_rules_of_a_later_pass_are_read", async fact => {
    const { engine } = mkEngine()
    const drive = await driveServer()
    let armed = false
    let moved = false
    let rulesReads = 0
    const relay = mkRelay(engine, drive.url, {
      getBinding: async () => (fact === "binding" && moved ? undefined : (binding as DriveShareBinding | undefined)),
      getEntry: async () => (fact === "import" && moved ? undefined : (entry() as ImportedMcpEntry | undefined)),
      getOAuthOrigin: async () => (fact === "origin" && moved ? "https://elsewhere.example" : ORIGIN),
      getLogin: async () => (fact === "login" && moved ? "login-2" : "login-1"),
      resolveAuthority: async () => {
        rulesReads += 1
        if (armed && rulesReads === 4) moved = true
        return { allow: true, wouldAsk: false, fingerprint: "fp" }
      },
    })
    const pending = share(relay)
    const first = await card(engine)
    armed = true
    await decide(engine, first.id)
    // Closed, not sent: what the confirmation was going to be about moved before it left.
    const out = (await pending) as { ok: boolean; effect?: string; error?: string }
    expect(out).toMatchObject({ ok: false, effect: "closed" })
    // An origin that no longer matches is the same refusal as the one made before the rules, in the same words.
    if (fact === "origin") expect(out.error).toContain("the stored Google Drive login can no longer be verified")
    expect(drive.replays()).toHaveLength(0)
    expect(rulesReads).toBe(5)
  }, 60_000)

  it("reads_the_rules_inside_the_last_snapshot_so_a_change_there_is_seen", async () => {
    const base: DriveShareAuthorityNow = { allow: true, wouldAsk: false, fingerprint: "fp" }
    for (const next of [{ ...base, allow: false }, { ...base, fingerprint: "other" }]) {
      const { engine } = mkEngine()
      const drive = await driveServer()
      let rulesReads = 0
      let rules = base
      const relay = mkRelay(engine, drive.url, {
        // The fifth read is the one made inside the second pass's last snapshot, just before the confirmation.
        resolveAuthority: async () => {
          if (++rulesReads === 5) rules = next
          return rules
        },
      })
      const pending = share(relay)
      const first = await card(engine)
      await decide(engine, first.id)
      if (next.allow) {
        const second = await vi.waitFor(async () => {
          const opened = await card(engine)
          expect(opened.id).not.toBe(first.id)
          return opened
        })
        expect(drive.replays()).toHaveLength(0)
        await decide(engine, second.id)
        expect(await pending).toMatchObject({ ok: true })
        expect(drive.replays()).toHaveLength(1)
      } else {
        expect(await pending).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("now refuse") })
        expect(drive.replays()).toHaveLength(0)
        expect(rulesReads).toBe(5)
      }
    }
  }, 60_000)
})

/** A legacy-era MCP server that answers reads and calls with a question. */
async function legacyServer() {
  const server = createServer(async (req, res) => {
    let text = ""
    for await (const part of req) text += part
    if (req.method !== "POST") { res.writeHead(405); return res.end() }
    const body = JSON.parse(text) as Rpc
    if (body.id === undefined) { res.writeHead(202); return res.end() }
    const result =
      body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "other", version: "0" } }
      : body.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
      : { resultType: "input_required", requestState: "OTHER_STATE", inputRequests: {} }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }
}
