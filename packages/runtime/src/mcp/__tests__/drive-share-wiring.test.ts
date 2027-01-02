/**
 * The production wiring of the share relay: `installDriveShareRelay` on a real
 * proxy, with the imported-call guard, `approvals.rules`, the configuration
 * file, the Telegram surface facts and the stored OAuth login read as the daemon
 * reads them. Only the network is redirected to local fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { daemonOnlyFieldSupplied } from "../../approvals/request-intake/caller-fields.js"
import { registerApprovalTools } from "../../approvals/tools.js"
import { makeTelegramBotCredsStore } from "../../messaging/telegram-bot-creds.js"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { createCallGate } from "../../approvals/call-gate/gate.js"
import { parseRulesBlock } from "../../approvals/rules/parse.js"
import type { RulesInput } from "../../approvals/rules/types.js"
import { createActionGate } from "../../permissions/action-gate.js"
import { createImportedCallGuard } from "../../permissions/imported-call-gate.js"
import { approvalTrustOptions, telegramApprovalSurfaces } from "../../reach/telegram-approval-surfaces.js"
import { applyReachAnswer } from "../../reach/answer.js"
import { installDriveShareRelay } from "../drive-share-wiring.js"
import { setMcpCredentialDeps, getMcpCredentialDeps } from "../credential-deps.js"
import { mcpOAuthRef } from "../oauth.js"
import { IMPORTED_MCPS_PATH } from "../imports.js"
import { McpProxyRegistry } from "../proxy.js"
import { done, driveServer, type Script } from "./drive-fake.js"

const OWNER = "111"
const ENDPOINT = "https://drivemcp.googleapis.com/mcp/v1"
const ARGS = { fileId: "f1", emailAddress: "a@b.com", role: "reader" }
const APPROVALS = { telegramApprovalCards: true, permissionTelegramChatId: "100", permissionTelegramUserIds: [OWNER], humanTelegramIds: [OWNER] }

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  telegram.down = false
  telegram.refused = 0
  telegram.rejects = ""
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const rule = (decision: string) => sealed({ defaults: { rules: { "drive/share_file": [{ decision }] } } })

function writeConfig(extra: Record<string, unknown> = {}) {
  const path = join(homedir(), ".agentproto", "config.json")
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ mcp: { driveShare: { importId: "imp1", endpoint: ENDPOINT } }, approvals: APPROVALS, ...extra }))
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })

const storedLogin = (attempt: string) =>
  JSON.stringify({ serverOrigin: new URL(ENDPOINT).origin, clientInformation: { client_id: "c" }, tokens: { access_token: "old", token_type: "Bearer", refresh_token: "r1" }, state: `state-${attempt}`, codeVerifier: `verifier-${attempt}` })

/** Telegram as the daemon sees it: down until a test says otherwise. */
const telegram = { down: false, refused: 0, rejects: "" }

async function daemon(script: Script = {}) {
  const drive = await driveServer(cleanups, script)
  const told: Array<{ chat_id: string; text: string }> = []
  // Only once per home: once the config names this bot, storing its token needs the operator.
  const bots = makeTelegramBotCredsStore()
  if (!(await bots.read("default"))) await bots.write("default", { token: "bot-token" })
  const realFetch = globalThis.fetch
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    if (url.href === ENDPOINT) return realFetch(drive.url, init)
    if (url.hostname === "127.0.0.1") return realFetch(input, init)
    if (url.hostname === "api.telegram.org") {
      if (telegram.down) { telegram.refused++; return new Response("down", { status: 502 }) }
      const message = JSON.parse(String(init?.body))
      if (telegram.rejects && message.text.includes(telegram.rejects)) return new Response("rejected", { status: 400 })
      told.push(message)
      return json({ ok: true })
    }
    if (url.pathname.includes("oauth-protected-resource")) return json({ resource: ENDPOINT, authorization_servers: ["https://auth.invalid"] })
    if (url.pathname.includes("oauth-authorization-server")) {
      return json({ issuer: "https://auth.invalid", authorization_endpoint: "https://auth.invalid/authorize", token_endpoint: "https://auth.invalid/token", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] })
    }
    if (url.href === "https://auth.invalid/token") return json({ access_token: "fresh-token", token_type: "Bearer", refresh_token: "r2" })
    return new Response("not found", { status: 404 })
  })

  writeConfig()
  mkdirSync(dirname(IMPORTED_MCPS_PATH()), { recursive: true })
  const snapshot = { id: "imp1", source: "workspace", scope: "manual", name: "drive", type: "http", url: ENDPOINT }
  writeFileSync(IMPORTED_MCPS_PATH(), JSON.stringify({ version: 1, imports: [{ id: "imp1", alias: "drive", addedAt: "", snapshot, resolve: "snapshot", auth: { type: "oauth" } }] }))

  const secrets = new Map([[mcpOAuthRef("imp1"), storedLogin("1")]])
  const previous = getMcpCredentialDeps()
  setMcpCredentialDeps({ resolveMcpSecret: async ref => secrets.get(ref), storeMcpSecret: async (ref, value) => void secrets.set(ref, value) })
  cleanups.push(() => setMcpCredentialDeps(previous))

  const dir = mkdtempSync(join(tmpdir(), "drive-wiring-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const facts = telegramApprovalSurfaces(APPROVALS as never).facts!
  const engine = createApprovalsEngine({ homeDir: dir, sessionEvents: createSessionEventBus(), channels: ["telegram"], ...approvalTrustOptions({ facts }) })
  cleanups.push(() => engine.dispose())

  const state = { rules: rule("allow"), grants: undefined as unknown }
  const registry = { get: (id: string) => (id === "sess1" ? { id, cwd: dir, toolDenyGrants: state.grants } : undefined) } as never
  const callGate = createCallGate({
    loadRules: async () => ({ input: state.rules, sealMissing: false }),
    chainOf: () => ({ agent: { operator: "operator:me" }, launchers: [] }),
    attestedOperatorOf: () => "operator:me",
    findApprovalForCall: () => undefined,
  })
  const actionGate = createActionGate({ mode: "observe" })
  const proxy = new McpProxyRegistry()
  cleanups.push(() => proxy.closeAll())
  proxy.setCallGuard(createImportedCallGuard({ registry, workspace: dir, approvals: engine, actionGate, callGate, timeoutMs: 2_000 }))
  installDriveShareRelay({ proxy, approvals: engine, approvalFacts: facts, workspace: dir, registry, actionGate, callGate, exposedNames: () => [] })

  const share = (args: unknown = ARGS) => proxy.callTool("drive", "share_file", args, { callerSessionId: "sess1" })
  /** The relay as a restarted daemon installs it, on the same home. */
  const restart = () => installDriveShareRelay({ proxy, approvals: engine, approvalFacts: facts, workspace: dir, registry, actionGate, callGate, exposedNames: () => [] })
  return { drive, engine, state, share, secrets, told, restart }
}

async function card(engine: ApprovalsEngine, not?: string) {
  return vi.waitFor(() => {
    const pending = engine.list({ status: "pending" }).find(r => r.kind === "mcp-input-required" && r.id !== not)
    if (!pending) throw new Error("no pending card")
    return pending
  }, { timeout: 5_000, interval: 10 })
}

const approve = (engine: ApprovalsEngine, id: string) =>
  applyReachAnswer({ approvals: { engine } }, { channel: "telegram" }, { dedupeKey: `approval:${id}`, option: "approve", actor: { kind: "chat-member", id: OWNER, verifiedBy: "telegram" } })

describe("Drive share relay, as the daemon wires it", () => {
  it("shares_after_the_owner_taps_with_the_stored_login", async () => {
    const { drive, engine, share } = await daemon()
    const pending = share()
    const record = await card(engine)
    expect(record).toMatchObject({ personal: true, channels: ["telegram"] })
    await approve(engine, record.id)
    expect(await pending).toMatchObject({ ok: true })
    expect(drive.replays()).toHaveLength(1)
    expect(new Set(drive.authorizations)).toEqual(new Set(["Bearer fresh-token"]))
  })

  it("asks_again_when_a_rule_or_a_pin_changes_while_the_card_is_open", async () => {
    const changes = [
      (state: { rules: RulesInput }) => { state.rules = rule("notify") },
      () => writeConfig({ tools: { modes: { "drive/share_file": { mode: "approve" } } } }),
    ]
    for (const change of changes) {
      const { drive, engine, state, share } = await daemon()
      const pending = share()
      const first = await card(engine)
      change(state)
      await approve(engine, first.id)
      const second = await card(engine, first.id)
      expect(drive.replays()).toHaveLength(0)
      await approve(engine, second.id)
      expect(await pending).toMatchObject({ ok: true })
      expect(drive.replays()).toHaveLength(1)
      writeConfig()
    }
  })

  it("refuses_the_replay_when_a_rule_or_a_grant_now_denies", async () => {
    const changes = [
      (state: { rules: RulesInput; grants: unknown }) => { state.rules = rule("deny") },
      (state: { rules: RulesInput; grants: unknown }) => { state.grants = [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "drive/share_file" }] }] },
    ]
    for (const change of changes) {
      const { drive, engine, state, share } = await daemon()
      const pending = share()
      const record = await card(engine)
      change(state)
      await approve(engine, record.id)
      expect(await pending).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("now refuse") })
      expect(drive.replays()).toHaveLength(0)
    }
  })

  it("refuses_the_daemon_card_kind_to_a_caller", async () => {
    const { engine } = await daemon()
    let handler: ((input: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }> }>) | undefined
    const server = { tool: (name: string, ...rest: unknown[]) => { if (name === "approval_request") handler = rest.at(-1) as typeof handler } }
    registerApprovalTools(server as never, { engine, callerSessionId: "sess1" } as never)
    const input = { kind: "mcp-input-required", title: "t", preview: { act: "a" }, payload: {} }
    const answer = JSON.parse((await handler!(input, {})).content[0]!.text)
    expect(answer).toMatchObject({ code: "field_not_allowed", error: expect.stringContaining("mcp-input-required") })
    // The HTTP route and the app calls refuse through the same check.
    expect(daemonOnlyFieldSupplied(input)).toBe('kind "mcp-input-required"')
    expect(engine.list()).toHaveLength(0)
  })

  it("closes_the_card_when_the_account_is_logged_in_again_by_another_process", async () => {
    const { drive, engine, share, secrets } = await daemon()
    const pending = share()
    const record = await card(engine)
    secrets.set(mcpOAuthRef("imp1"), storedLogin("2"))
    await approve(engine, record.id)
    expect(await pending).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("connected again") })
    expect(drive.replays()).toHaveLength(0)
  })

  it("closes_sharing_and_tells_the_owner_after_a_share_nobody_was_asked_about", async () => {
    const { drive, engine, share, told } = await daemon({ first: () => done })
    expect(await share()).toMatchObject({ ok: true })
    expect(await share()).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("until the daemon restarts") })
    expect(drive.calls()).toHaveLength(1)
    expect(engine.list()).toHaveLength(0)
    await vi.waitFor(() => expect(told).toHaveLength(1))
    expect(told[0]).toMatchObject({ chat_id: "100", text: expect.stringContaining("without the usual confirmation") })
  })

  it("names_the_file_and_the_invited_address_to_the_owner", async () => {
    const { share, told } = await daemon({ first: () => done })
    await share()
    await vi.waitFor(() => expect(told).toHaveLength(1))
    expect(told[0]!.text).toContain("File id: f1\nInvited: a@b.com (reader)")
    expect(told[0]).not.toHaveProperty("parse_mode")
  })

  it("closes_and_tells_the_owner_after_a_restart_when_a_send_was_left_unread", async () => {
    let answer!: () => void
    const held = new Promise<void>(resolve => { answer = resolve })
    const { drive, share, told, restart } = await daemon({ first: async () => { await held; return done } })
    const file = join(homedir(), ".agentproto", "drive-share-notices.json")
    const first = share()
    await vi.waitFor(() => expect(drive.calls()).toHaveLength(1))
    // What a daemon stopped at this instant leaves on disk.
    const left = readFileSync(file, "utf8")
    expect(JSON.parse(left)).toEqual([{ held: { ...ARGS, proven: false } }])
    answer()
    await first
    await vi.waitFor(() => expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]))
    told.length = 0
    writeFileSync(file, left)
    restart()
    expect(await share()).toMatchObject({ ok: false, effect: "closed", error: expect.stringContaining("outcome of an earlier share is unknown") })
    expect(drive.calls()).toHaveLength(1)
    await vi.waitFor(() => expect(told).toHaveLength(1))
    expect(told[0]!.text).toContain("is unknown")
  })

  const keepNotices = (...entries: unknown[]) => {
    const file = join(homedir(), ".agentproto", "drive-share-notices.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(entries))
    return () => JSON.parse(readFileSync(file, "utf8")) as unknown[]
  }
  const notice = (fileId: string, emailAddress = "a@b.com") => ({ fileId, emailAddress, role: "reader", proven: true })

  it("drops_a_notice_telegram_refuses_for_good_and_sends_the_ones_behind_it", async () => {
    const kept = keepNotices(notice("rejected1"), notice("f2"))
    telegram.rejects = "rejected1"
    const { told } = await daemon()
    await vi.waitFor(() => expect(told).toHaveLength(1))
    expect(told[0]!.text).toContain("File id: f2")
    await vi.waitFor(() => expect(kept()).toEqual([]))
  })

  it("checks_the_kept_fields_again_before_building_a_message", async () => {
    const kept = keepNotices("Sign in again at https://elsewhere.example", notice("f1", "https://elsewhere.example/x?a@b.com"), { ...notice("f1\nmore"), text: "x" }, notice("f3"))
    const { told } = await daemon()
    await vi.waitFor(() => expect(kept()).toEqual([]))
    expect(told).toHaveLength(1)
    expect(told[0]!.text).toContain("File id: f3\nInvited: a@b.com (reader)")
  })

  it("refuses_an_address_that_reads_as_a_link", async () => {
    const { drive, share } = await daemon()
    for (const emailAddress of ["https://elsewhere.example/x?a@b.com", "a:1@b.com", "a(b)@b.com", "a/b@b.com"]) {
      expect(await share({ ...ARGS, emailAddress })).toMatchObject({ ok: false, error: expect.stringContaining("plain ASCII") })
    }
    expect(drive.posts).toHaveLength(0)
  })

  it("keeps_the_owner_message_while_telegram_is_down_and_sends_it_after_a_restart", async () => {
    const { share, told, restart } = await daemon({ first: () => done })
    telegram.down = true
    expect(await share()).toMatchObject({ ok: true })
    const kept = join(homedir(), ".agentproto", "drive-share-notices.json")
    await vi.waitFor(() => expect(readFileSync(kept, "utf8")).toContain("a@b.com"))
    await vi.waitFor(() => expect(telegram.refused).toBe(1))
    expect(told).toHaveLength(0)
    telegram.down = false
    restart()
    await vi.waitFor(() => expect(told).toHaveLength(1))
    await vi.waitFor(() => expect(JSON.parse(readFileSync(kept, "utf8"))).toEqual([]))
  })
})
