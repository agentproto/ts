/**
 * The production wiring of the share relay: `installDriveShareRelay` on a real
 * proxy, with the imported-call guard, `approvals.rules`, the configuration
 * file, the Telegram surface facts and the stored OAuth login read as the daemon
 * reads them. Only the network is redirected to local fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { driveServer } from "./drive-fake.js"

const OWNER = "111"
const ENDPOINT = "https://drivemcp.googleapis.com/mcp/v1"
const ARGS = { fileId: "f1", emailAddress: "a@b.com", role: "reader" }
const APPROVALS = { telegramApprovalCards: true, permissionTelegramChatId: "100", permissionTelegramUserIds: [OWNER], humanTelegramIds: [OWNER] }

const cleanups: Array<() => unknown> = []
afterEach(async () => {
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

async function daemon() {
  const drive = await driveServer(cleanups)
  const realFetch = globalThis.fetch
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    if (url.href === ENDPOINT) return realFetch(drive.url, init)
    if (url.hostname === "127.0.0.1") return realFetch(input, init)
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

  const secrets = new Map([[mcpOAuthRef("imp1"), JSON.stringify({ serverOrigin: new URL(ENDPOINT).origin, clientInformation: { client_id: "c" }, tokens: { access_token: "old", token_type: "Bearer", refresh_token: "r1" } })]])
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

  const share = () => proxy.callTool("drive", "share_file", ARGS, { callerSessionId: "sess1" })
  return { drive, engine, state, share }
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
})
