/**
 * The call token of a launched app tool, end to end through `runBundledAppTool` and a real CLI driver process:
 * delivered only to a driver that asks for it, valid while the call runs, dead when it ends however it ends,
 * never in the output or the error text, and the proof of a written rule asked for from inside the call.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createCallGate } from "../../approvals/call-gate/gate.js"
import { installCallGate } from "../../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../../approvals/rules/parse.js"
import type { RulesInput } from "../../approvals/rules/types.js"
import { answerCallProof } from "../../approvals/app-calls/proof.js"
import { APP_CALL_TOKEN_ENV, clearCallTokens, verifyCallToken } from "../../approvals/app-calls/tokens.js"
import { runWithProof } from "../../operator-proof/context.js"
import { appToolModeTarget } from "../../tool-mode/index.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../../approvals/registry.js"
import { consumeWithCallToken, openWithCallToken } from "../../approvals/app-calls/open.js"
import { mintCallToken } from "../../approvals/app-calls/tokens.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { runBundledAppTool } from "../bundled-tool.js"
import { revokeSessionTokens } from "../../sessions/credentials.js"
import { driversPassEnv } from "../../approvals/app-calls/launch.js"
import type { AppToolApprovals } from "../tool-approval.js"
import type { InstalledApp } from "../registry.js"

const APP = "@example/notes"
let dir: string
let rules: RulesInput
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }

async function writeManifest(kind: "tools" | "drivers", id: string, file: "TOOL.md" | "DRIVER.md", data: Record<string, unknown>): Promise<void> {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

/** A tool whose driver (a node process) records the token it was given, waits for a `go` file, then answers. */
async function buildApp(opts: { pass: string[]; exit?: number; toolRef?: string; approval?: string; declareApprovalId?: boolean; required?: string[] }): Promise<void> {
  const script = [
    'var fs = require("fs");',
    `var d = ${JSON.stringify(dir)};`,
    `var t = process.env.${APP_CALL_TOKEN_ENV} || null;`,
    // Atomic: written aside then renamed, so a reader never sees the file created and still empty.
    'fs.writeFileSync(d + "/token.tmp", t || "none"); fs.renameSync(d + "/token.tmp", d + "/token.txt");',
    'var iv = setInterval(function () {',
    '  if (!fs.existsSync(d + "/go")) return;',
    '  clearInterval(iv);',
    `  if (${opts.exit ?? 0}) { console.error("env: " + t); process.exit(${opts.exit ?? 0}); }`,
    '  console.log(JSON.stringify({ echo: t, has: t !== null }));',
    '}, 20);',
  ].join(" ")
  await writeManifest("tools", "send", "TOOL.md", {
    schema: "agentproto/tool/v1", id: "send", name: "Send", description: "Sends a note.", version: "1.0.0", approval: opts.approval ?? "auto",
    inputs: { type: "object", ...(opts.required ? { required: opts.required } : {}), properties: opts.declareApprovalId === false ? {} : { approvalId: { type: "string" }, to: { type: "string" } } },
    outputs: { type: "object", required: ["has"], properties: { echo: { type: ["string", "null"] }, has: { type: "boolean" } } },
  })
  await writeManifest("drivers", "send-cli", "DRIVER.md", {
    schema: "agentproto/driver/v1", id: "send-cli", name: "Send driver", description: "Records its token.", version: "1.0.0", kind: "cli",
    implements: [{ tool: opts.toolRef ?? "send", version: "*", metadata: { cli: { argv: ["-e", script], outputFormat: "json" } } }],
    metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: opts.pass } } } },
  })
}

async function until<T>(fn: () => T | undefined, ms = 8000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = fn()
    if (v !== undefined) return v
    if (Date.now() - start > ms) throw new Error("timed out")
    await new Promise(r => setTimeout(r, 15))
  }
}
const seenToken = () => until(() => (existsSync(join(dir, "token.txt")) ? readFileSync(join(dir, "token.txt"), "utf8") || undefined : undefined))
const release = () => writeFileSync(join(dir, "go"), "")

const run = (extra: { callerSessionId?: string; signal?: AbortSignal } = {}) =>
  runBundledAppTool(dir, "send", {}, undefined, undefined, extra.callerSessionId, { appId: APP, ...(extra.signal ? { signal: extra.signal } : {}) })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "app-call-token-"))
  rules = none
  clearCallTokens()
  installCallGate(createCallGate({
    loadRules: async () => ({ input: rules, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: () => undefined,
  }))
})
afterEach(() => {
  installCallGate(undefined)
  clearCallTokens()
  rmSync(dir, { recursive: true, force: true })
})

describe("a driver that asks for the token", () => {
  it("gets it while the call runs, loses it when the call ends, and never returns it in the output", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV] })
    const pending = run({ callerSessionId: "sess_a" })
    const token = await seenToken()
    expect(token).toMatch(/^apct_[A-Za-z0-9_-]{43}$/)
    expect(verifyCallToken(token)).toMatchObject({ ok: true, grant: { appId: APP, toolId: "send", sessionId: "sess_a" } })
    release()
    const out = await pending
    expect(JSON.stringify(out)).not.toContain(token)
    expect(out).toMatchObject({ found: true, output: { has: true } })
    expect(verifyCallToken(token)).toMatchObject({ ok: false, code: "app_call_unknown" })
  })

  it("dies when the call fails, and the error text does not hold it", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], exit: 3 })
    const pending = run().catch((e: unknown) => e as Error)
    const token = await seenToken()
    release()
    const err = await pending
    expect(err).toBeInstanceOf(Error)
    expect(String((err as Error).message)).not.toContain(token)
    expect(String((err as Error).stack)).not.toContain(token)
    expect(verifyCallToken(token).ok).toBe(false)
  })

  it("dies when the call is cancelled", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV] })
    const ctl = new AbortController()
    const pending = run({ signal: ctl.signal }).catch((e: unknown) => e as Error)
    const token = await seenToken()
    expect(verifyCallToken(token).ok).toBe(true)
    ctl.abort()
    await pending
    expect(verifyCallToken(token).ok).toBe(false)
  })

  it("is never in the command line of the driver", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV] })
    const pending = run()
    const token = await seenToken()
    const { execFileSync } = await import("node:child_process")
    const ps = execFileSync("ps", ["-axo", "args"], { encoding: "utf8" })
    expect(ps).not.toContain(token)
    release()
    await pending
  })
})

describe("the driver names the tool the way a DRIVER.md may", () => {
  it.each(["send", "./tools/send", "tools/send", "./tools/send/TOOL.md"])("implements[].tool %s still gets the token", async ref => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], toolRef: ref })
    const pending = run()
    expect(await seenToken()).toMatch(/^apct_/)
    release()
    await pending
  })

  it("a driver that implements another tool is not read as asking", () => {
    const drivers = [{ implements: [{ tool: "./tools/other" }], metadata: { cli: { sandbox: { env: { pass: [APP_CALL_TOKEN_ENV] } } } } }]
    expect(driversPassEnv(drivers, "send", APP_CALL_TOKEN_ENV)).toBe(false)
    expect(driversPassEnv(drivers, "other", APP_CALL_TOKEN_ENV)).toBe(true)
  })
})

describe("a session that retires while the approval is awaited", () => {
  const approvals = (during: () => void): AppToolApprovals => ({
    request: () => ({ id: "a", status: "pending" }),
    wait: async () => { during(); return { id: "a", status: "approved" } },
    consume: () => undefined,
  }) as unknown as AppToolApprovals
  const runWith = (a: AppToolApprovals) => runBundledAppTool(dir, "send", {}, undefined, undefined, "sess_a", { appId: APP, approvals: a })

  it("gets the token when nothing retired", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const pending = runWith(approvals(() => undefined))
    expect(await seenToken()).toMatch(/^apct_/)
    release()
    await pending
  })

  it("is handed no token, and the call still runs", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const pending = runWith(approvals(() => { revokeSessionTokens("sess_a") }))
    expect(await seenToken()).toBe("none")
    release()
    expect(await pending).toMatchObject({ found: true, output: { has: false } })
  })

  it("retiring while the manifest loads, before the first await resolves, gets no token either", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const pending = runWith(approvals(() => undefined))
    revokeSessionTokens("sess_a")
    expect(await seenToken()).toBe("none")
    release()
    expect(await pending).toMatchObject({ found: true, output: { has: false } })
  })

  it("another session retiring changes nothing", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const pending = runWith(approvals(() => { revokeSessionTokens("sess_b") }))
    expect(await seenToken()).toMatch(/^apct_/)
    release()
    await pending
  })
})

describe("what the token keeps of the launch", () => {
  it("the approval consumed to start the call and the manifest's declarations", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const approvals = { request: () => ({ id: "apr_1", status: "pending" }), wait: async () => ({ id: "apr_1", status: "approved" }), consume: () => undefined } as unknown as AppToolApprovals
    const installed = { appId: APP, approvals: { categories: { "send-draft": "outbound" }, controls: ["send-draft"] } } as unknown as InstalledApp
    const pending = runBundledAppTool(dir, "send", {}, undefined, undefined, "sess_a", { appId: APP, approvals, installed })
    const token = await seenToken()
    expect(verifyCallToken(token)).toMatchObject({ ok: true, grant: { approvalId: "apr_1", declared: { categories: { "send-draft": "outbound" }, controls: ["send-draft"] } } })
    release()
    await pending
  })

  it("an exception that lifted a deny is recorded as one on the token", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const approvals = { request: () => ({ id: "x", status: "pending" }), wait: async () => undefined, consume: () => undefined } as unknown as AppToolApprovals
    installCallGate({ check: async () => ({ kind: "approved", id: "apr_ex", exception: true, operationId: "op_x", reports: [] }) } as never)
    const lifted = runBundledAppTool(dir, "send", {}, undefined, undefined, "sess_a", { appId: APP, approvals })
    const first = verifyCallToken(await seenToken())
    if (!first.ok) throw new Error("the token should be live")
    expect(first.grant).toMatchObject({ approvalId: "apr_ex", approvalException: true })
    release()
    await lifted
  })

  it("no approval and no block: neither is recorded", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV] })
    const pending = run()
    const checked = verifyCallToken(await seenToken())
    if (!checked.ok) throw new Error("the token should be live")
    expect(checked.grant.approvalId).toBeUndefined()
    expect(checked.grant.declared).toBeUndefined()
    release()
    await pending
  })
})

describe("a driver that does not ask for it: nothing changes", () => {
  it("receives no token, and none is minted for it", async () => {
    await buildApp({ pass: ["PATH"] })
    const pending = run({ callerSessionId: "sess_a" })
    expect(await seenToken()).toBe("none")
    release()
    expect(await pending).toMatchObject({ found: true, output: { has: false } })
  })
})

describe("the proof asked for from inside the call", () => {
  const asRule = (decision: unknown) => { rules = { sealed: parseRulesBlock({ defaults: { rules: { [appToolModeTarget(APP, "send")]: decision } } }), unsealed: { state: "absent" } } }
  const proofOf = async (token: string) => answerCallProof(token, { appId: APP, tool: "send" })

  it("a written allow gives one proof, as a rule's answer", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV] })
    asRule("allow")
    const pending = run({ callerSessionId: "sess_a" })
    const token = await seenToken()
    const first = await proofOf(token)
    expect(first).toMatchObject({ status: 200, body: { proof: "rule", decidedBy: "rule", session: { proved: false } } })
    expect(await proofOf(token)).toMatchObject({ status: 403, body: { error: "app_call_proof_used" } })
    release()
    await pending
    expect(await proofOf(token)).toMatchObject({ status: 403, body: { error: "app_call_unknown" } })
  })

  it("names the session only when the daemon proved it at launch", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV] })
    asRule("allow")
    const pending = runWithProof({ current: () => ({ kind: "session", sessionId: "sess_a" }) }, () => run({ callerSessionId: "sess_a" }))
    const token = await seenToken()
    expect(await proofOf(token)).toMatchObject({ status: 200, body: { session: { proved: true, id: "sess_a" } } })
    release()
    await pending
  })

  it("the tool's own auto default gives no proof", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV] })
    rules = { sealed: parseRulesBlock({ defaults: { rules: { "app:@example/other/x": "deny" } } }), unsealed: { state: "absent" } }
    const pending = run({ callerSessionId: "sess_a" })
    const token = await seenToken()
    expect(await proofOf(token)).toMatchObject({ status: 403, body: { error: "no_rule_proof" } })
    release()
    await pending
  })

  it("a rule removed after the launch gives no proof", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV] })
    asRule("allow")
    const pending = run({ callerSessionId: "sess_a" })
    const token = await seenToken()
    rules = none
    expect(await proofOf(token)).toMatchObject({ status: 403, body: { error: "no_rule_proof" } })
    release()
    await pending
  })
})

describe("one card under an ask rule, through a real driver", () => {
  const B = appToolModeTarget(APP, "send")
  const A = appToolModeTarget(APP, "send_request")
  let engine: ApprovalsEngine
  beforeEach(() => {
    engine = createApprovalsEngine({ homeDir: dir, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL], appManifest: () => ({ categories: { "send-draft": "outbound" as const }, controls: ["send-draft"] }) })
    rules = { sealed: parseRulesBlock({ defaults: { rules: { [B]: { decision: "ask", approver: ["owner"] } } } }), unsealed: { state: "absent" } }
    installCallGate(createCallGate({
      loadRules: async () => ({ input: rules, sealMissing: false }),
      chainOf: () => ({ agent: { operator: "operator:writer" }, launchers: [] }),
      attestedOperatorOf: () => "operator:writer",
      findApprovalForCall: q => engine.findApprovalForCall(q),
    }))
  })
  afterEach(() => engine.dispose())

  /** The app's own yes about tool B, requested by `sess_a` from a call of tool A. */
  async function granted(): Promise<string> {
    const { token } = mintCallToken({ appId: APP, toolId: "send_request", sessionId: "sess_a", sessionProved: true, gateCall: { site: "app", target: A, payload: {}, sessionId: "sess_a", declaredDefault: "always", mutates: true } })
    const r = await openWithCallToken(token, { kind: "send-draft", title: "Send", payload: { draft: 1 }, target: B }, engine)
    const id = (r.body as { id: string }).id
    await engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" })
    return id
  }
  const proved = <T,>(fn: () => T): T => runWithProof({ current: () => ({ kind: "session", sessionId: "sess_a" }) }, fn)
  const callWith = (args: Record<string, unknown>, approvals: unknown = engine, extra: { signal?: AbortSignal } = {}) =>
    runBundledAppTool(dir, "send", args, undefined, undefined, "sess_a", { appId: APP, approvals: approvals as never, timeoutMs: 40, ...extra })
  const cards = () => engine.list().filter(r => r.kind.startsWith("app-tool:"))

  it("a proved session whose driver takes the token: no card, the token names the held approval, the app consumes it", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const id = await granted()
    const pending = proved(() => callWith({ approvalId: id }))
    const token = await seenToken()
    expect(verifyCallToken(token)).toMatchObject({ ok: true, grant: { reservedApprovalId: id } })
    expect(cards()).toHaveLength(0)
    expect((await consumeWithCallToken(token, id, engine.getPayload(id), engine)).status).toBe(200)
    release()
    expect(await pending).toMatchObject({ found: true })
    expect(cards()).toHaveLength(0)
  })

  it("a driver with the token but a tool that does not declare approvalId: the daemon's card, the approval intact", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always", declareApprovalId: false })
    const id = await granted()
    await expect(proved(() => callWith({ approvalId: id }))).rejects.toThrow(/approval (expired|timed out)/)
    expect(cards()).toHaveLength(1)
    expect(engine.get(id)).toMatchObject({ status: "approved" })
    expect(engine.get(id)?.reservedFor).toBeUndefined()
  })

  it("a driver that does not take the token: no link, the daemon's card", async () => {
    await buildApp({ pass: [], approval: "always" })
    const id = await granted()
    await expect(proved(() => callWith({ approvalId: id }))).rejects.toThrow(/approval (expired|timed out)/)
    expect(cards()).toHaveLength(1)
    expect(engine.get(id)?.reservedFor).toBeUndefined()
  })

  it("a session that was only declared: no link, the daemon's card", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const id = await granted()
    await expect(callWith({ approvalId: id })).rejects.toThrow(/approval (expired|timed out)/)
    expect(cards()).toHaveLength(1)
  })

  it("a call that stops before the tool starts gives the approval back", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const id = await granted()
    const ctl = new AbortController()
    const approvals = { ...engine, reserveGranted: (...a: Parameters<ApprovalsEngine["reserveGranted"]>) => { const ok = engine.reserveGranted(...a); ctl.abort(); return ok } }
    await expect(proved(() => callWith({ approvalId: id }, approvals, { signal: ctl.signal }))).rejects.toThrow()
    expect(engine.get(id)?.reservedFor).toBeUndefined()
    expect(cards()).toHaveLength(0)
  })

  it("an input the tool's schema refuses never starts a driver: the approval is given back and the error is the tool's", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always", required: ["to"] })
    const id = await granted()
    await expect(proved(() => callWith({ approvalId: id }))).rejects.toMatchObject({ code: "input_invalid" })
    expect(engine.get(id)).toMatchObject({ status: "approved" })
    expect(engine.get(id)?.reservedFor).toBeUndefined()
    expect(cards()).toHaveLength(0)
  })

  it("a session that retires after the hold: no token, no run, the approval given back", async () => {
    await buildApp({ pass: [APP_CALL_TOKEN_ENV], approval: "always" })
    const id = await granted()
    const approvals = { ...engine, reserveGranted: (...a: Parameters<ApprovalsEngine["reserveGranted"]>) => { const ok = engine.reserveGranted(...a); revokeSessionTokens("sess_a"); return ok } }
    await expect(proved(() => callWith({ approvalId: id }, approvals))).rejects.toThrow(/session ended/)
    expect(engine.get(id)?.reservedFor).toBeUndefined()
  })
})
