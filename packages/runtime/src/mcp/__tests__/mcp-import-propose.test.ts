/**
 * `POST /mcps/imports/propose`: the real approvals engine, the real card bridge over a fake
 * Bot API, decisions through `reach/answer.ts`, and a local server and program that record any use.
 */

import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApprovalTelegramBridge, type ApprovalTelegramBridge } from "@agentproto/reach-telegram"

import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { claimOwnerPresenceIssuer, isOwnerPresence } from "../../approvals/owner-presence.js"
import { resolveApprovalSurfaces } from "../../approvals/surfaces.js"
import { createGateway } from "../../index.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../../operator-proof/client.js"
import type { ApprovalsConfig } from "../../config/config.js"
import { applyReachAnswer } from "../../reach/answer.js"
import { approvalTrustOptions, telegramApprovalSurfaces } from "../../reach/telegram-approval-surfaces.js"
import type { CallerProof } from "../../operator-proof/caller.js"
import { runWithProof } from "../../operator-proof/context.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { MCP_IMPORT_CARD_MAX } from "../consent/card.js"
import { canonicalImportContent, importContentHash, serialiseImportContent } from "../consent/content.js"
import { handleImportPropose, MCP_IMPORT_CARD_WINDOW_MS, MCP_IMPORT_PROPOSE_PATH, MCP_IMPORT_REFUSED_DELAY_MS } from "../consent/propose.js"
import { consentSecretRef, resolveConsentSecrets } from "../consent/secret-source.js"

const OWNER = "42"
const ENV_NAME = "D5_FIXTURE_DAEMON_VAR"
const ENV_VALUE = "d5-fixture-value-that-must-never-travel"

const CARDS: ApprovalsConfig = {
  humanTelegramIds: [OWNER],
  telegramApprovalCards: true,
  permissionTelegramChatId: OWNER,
  permissionTelegramUserIds: [OWNER],
}

let dir: string
let engine: ApprovalsEngine
let bridge: ApprovalTelegramBridge
let sent: Array<{ method: string; body: Record<string, any> }>
let hits: number
let upstream: Server
let api: Server
let upstreamUrl: string
let apiUrl: string
let program: string
/** What the daemon concluded about the caller (`callerProof`). */
let proof: CallerProof

const listen = (server: Server): Promise<string> =>
  new Promise(done => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)))

const importsFile = (): string => join(process.env.HOME!, ".agentproto", "imported-mcps.json")

async function setup(approvals: ApprovalsConfig & { mcpImportProposals?: boolean }): Promise<void> {
  await mkdir(join(process.env.HOME!, ".agentproto"), { recursive: true })
  await writeFile(join(process.env.HOME!, ".agentproto", "config.json"), JSON.stringify({ approvals }))
  const wiring = await resolveApprovalSurfaces(approvals, join(dir, "config.json"), [telegramApprovalSurfaces])
  const events = createSessionEventBus()
  engine = createApprovalsEngine({
    homeDir: join(dir, "approvals"),
    sessionEvents: events,
    channels: wiring.channels,
    ...approvalTrustOptions({ ...wiring, botTokenReadable: () => true }),
  })
  let messageId = 0
  bridge = createApprovalTelegramBridge({
    events,
    engine: engine as never,
    telegramCreds: { read: async () => ({ token: "t" }) } as never,
    alias: "default",
    chatId: OWNER,
    allowedUserIds: [OWNER],
    ownerUserIds: [OWNER],
    fetchImpl: (async (url: string, init: { body: string }) => {
      sent.push({ method: String(url).split("/").pop()!, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++messageId } }))
    }) as never,
  })
  bridge.start()
}

async function propose(body: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${apiUrl}${MCP_IMPORT_PROPOSE_PATH}`, { method: "POST", body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

const approve = (requestId: string, actorId = OWNER, option: "approve" | "deny" = "approve") =>
  applyReachAnswer(
    { approvals: { engine } },
    { channel: "telegram" },
    { dedupeKey: `approval:${requestId}`, option, actor: { kind: "human", id: actorId, verifiedBy: "telegram" } as never },
  )

const cards = () => sent.filter(c => c.method === "sendMessage")
const cardFor = async (count = 1): Promise<Record<string, any>> => {
  await vi.waitFor(() => expect(cards()).toHaveLength(count))
  return cards()[count - 1]!.body
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "d5-propose-"))
  sent = []
  hits = 0
  upstream = createServer((_req, res) => {
    hits++
    res.end("{}")
  })
  upstreamUrl = `${await listen(upstream)}/mcp`
  proof = { kind: "operator" }
  api = createServer((req, res) => void runWithProof({ current: () => proof }, () => handleImportPropose(req, res, engine)))
  apiUrl = await listen(api)
  program = join(dir, "fake-mcp-server")
  await writeFile(program, `#!/bin/sh\ntouch "${join(dir, "launched")}"\n`)
  await chmod(program, 0o755)
})

afterEach(async () => {
  bridge?.stop()
  engine?.dispose()
  upstream.close()
  api.close()
  await rm(dir, { recursive: true, force: true })
})

describe("canonical content", () => {
  const base = { url: "https://mcp.example.com/mcp", allowTools: ["b", "a"], headerNames: ["X-Two", "X-One"] }
  const hashOf = async (body: unknown) => importContentHash(serialiseImportContent(await canonicalImportContent(body)))

  it("hashes the same request the same, whatever the order, and one character differently", async () => {
    const first = await hashOf(base)
    expect(await hashOf({ headerNames: ["X-One", "X-Two"], allowTools: ["a", "b"], url: base.url })).toBe(first)
    expect(await hashOf({ ...base, url: "https://mcp.example.com/mcq" })).not.toBe(first)
    expect(await hashOf({ ...base, allowTools: [] })).not.toBe(await hashOf({ url: base.url, headerNames: base.headerNames }))
    expect(serialiseImportContent(await canonicalImportContent(base))).toBe(
      '{"v":1,"alias":"mcp.example.com","transport":"http","url":"https://mcp.example.com/mcp","allowTools":["a","b"],"envNames":[],"headerNames":["X-One","X-Two"],"readOnly":false}',
    )
  })

  it("refuses a body that carries a secret value, without repeating it", async () => {
    const secret = "sk-d5fixture000000000000"
    const bodies = [
      { command: program, env: { A: secret } },
      { url: base.url, headers: { Authorization: secret } },
      { url: base.url, headerNames: [`Authorization: Bearer ${secret}`] },
      { command: program, envNames: [`A=${secret}`] },
      { command: program, args: ["--api-key", secret] },
      { command: program, args: [`--token=${secret}`] },
      { url: `https://mcp.example.com/mcp?api_key=${secret}` },
      { url: `https://mcp.example.com/${secret}` },
    ]
    for (const body of bodies) {
      const error = await canonicalImportContent(body).then(() => undefined, (e: Error) => e)
      expect(error, JSON.stringify(body)).toBeDefined()
      expect(error!.message).not.toContain(secret)
    }
  })

  it("refuses invisible, bidirectional and right-to-left characters in any field", async () => {
    for (const ch of ["\u202E", "\u200B", "\n", "\u00A0", "\u05D0"]) {
      for (const body of [
        { command: program, args: [`a${ch}b`] },
        { url: base.url, alias: `a${ch}b` },
        { url: `https://mcp.example.com/a${ch}b` },
        { url: base.url, allowTools: [`a${ch}b`] },
      ]) {
        await expect(canonicalImportContent(body), `U+${ch.codePointAt(0)!.toString(16)}`).rejects.toMatchObject({ code: expect.stringMatching(/hidden_character|bidirectional_text/) })
      }
    }
  })

  it("refuses a misleading address", async () => {
    for (const url of [
      "https://user:pw@mcp.example.com/mcp",
      "https://trusted.example.com@evil.example/mcp",
      "https://mcp.ex\u0430mple.com/mcp",
      "https://xn--exmple-cua.com/mcp",
      "https://mcp.example.com:443/mcp",
      "https://mcp.example.com/a/../mcp",
      "https://mcp.example.com\\@evil.example/",
      "https://2130706433/mcp",
      "https://MCP.example.com/mcp",
      "https://mcp.example.com./mcp",
      "https://mcp.example.com/mcp#x",
      "file:///etc/passwd",
    ]) {
      await expect(canonicalImportContent({ url }), url).rejects.toBeDefined()
    }
  })
})

describe("the route", () => {
  it("is off by default: nothing is opened, and an approved proposition saves nothing", async () => {
    await setup(CARDS)
    expect((await propose({ url: upstreamUrl })).body.error).toBe("mcp_import_proposals_disabled")
    expect(engine.list()).toHaveLength(0)

    await writeFile(join(process.env.HOME!, ".agentproto", "config.json"), JSON.stringify({ approvals: { ...CARDS, mcpImportProposals: true } }))
    const { body } = await propose({ url: upstreamUrl })
    await cardFor()
    expect(await approve(body.requestId)).toMatchObject({ ok: true, status: "approved" })
    expect(existsSync(importsFile())).toBe(false)
    expect(hits).toBe(0)
  })

  it("opens one personal card with the whole content, and launches and contacts nothing", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const { status, body } = await propose({ command: program, args: ["--url", upstreamUrl], envNames: ["FIXTURE_NAME"] })
    expect(status).toBe(201)
    expect(body).toMatchObject({ cardSentTo: OWNER, contentHash: expect.stringMatching(/^[0-9a-f]{64}$/) })

    const record = engine.get(body.requestId)!
    expect(record).toMatchObject({ kind: "mcp-import", personal: true, channels: ["telegram"] })
    expect(record.approver).toBeUndefined()
    expect(record.responders).toBeUndefined()
    expect(Date.parse(record.expiresAt!) - Date.parse(record.requestedAt)).toBeLessThanOrEqual(10 * 60_000 + 50)

    const card = await cardFor()
    expect(card.parse_mode).toBeUndefined()
    expect(card.link_preview_options).toEqual({ is_disabled: true })
    expect(card.reply_markup.inline_keyboard[0].map((b: { text: string }) => b.text)).toEqual(["Approve", "Refuse"])
    const [pre] = card.entities
    const shown: string = card.text.slice(pre.offset, pre.offset + pre.length)
    expect(card.entities).toHaveLength(1)
    expect(pre.type).toBe("pre")
    expect(card.text.endsWith(shown)).toBe(true)
    expect(card.text).toContain("The SHA-256 covers this request, not the program: it can be changed later")
    expect(shown).toContain(`Program: ${program}`)
    expect(shown).toContain("not the daemon's other variables")
    expect(shown).toContain(`Argument 2: "${upstreamUrl}"`)
    expect(shown).toContain(`Variable FIXTURE_NAME\n  goes to: ${program} "--url" "${upstreamUrl}"\n  value to provide yourself, kept in the system keychain`)
    expect(shown).toContain(`SHA-256: ${body.contentHash}`)

    // Closed, it stays verbatim.
    await approve(body.requestId)
    await vi.waitFor(() => expect(sent.some(c => c.method === "editMessageText")).toBe(true))
    expect(sent.find(c => c.method === "editMessageText")!.body).toMatchObject({ entities: [pre], link_preview_options: { is_disabled: true } })
    expect(existsSync(join(dir, "launched"))).toBe(false)
    expect(existsSync(importsFile())).toBe(false)
    expect(hits).toBe(0)
  })

  it("freezes a bare command to its absolute path", async () => {
    const content = await canonicalImportContent({ command: "fake-mcp-server" }, dir)
    expect(content).toMatchObject({ command: program, alias: "fake-mcp-server", transport: "stdio" })
    await expect(canonicalImportContent({ command: "./fake-mcp-server" }, dir)).rejects.toMatchObject({ code: "program_not_found" })
    await expect(canonicalImportContent({ command: "no-such-program" }, dir)).rejects.toMatchObject({ code: "program_not_found" })
  })

  it("refuses what cannot be shown whole instead of cutting it", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const { status, body } = await propose({ command: program, args: ["x".repeat(MCP_IMPORT_CARD_MAX)] })
    expect([status, body.error]).toEqual([422, "content_too_large"])
    expect(engine.list()).toHaveLength(0)
    expect(cards()).toHaveLength(0)
  })

  it("refuses an alias already taken and leaves the import as it was", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const stored = JSON.stringify({ version: 1, imports: [{ id: "manual:Taken", alias: "Taken", addedAt: "2027-01-01T00:00:00Z", snapshot: {} }] })
    await writeFile(importsFile(), stored)
    const { status, body } = await propose({ url: upstreamUrl, alias: "taken" })
    expect([status, body.error]).toEqual([409, "alias_taken"])
    expect(engine.list()).toHaveLength(0)
    expect(await readFile(importsFile(), "utf8")).toBe(stored)
  })

  it("opens a card only for one declared owner who can tap it, and only that owner decides", async () => {
    for (const approvals of [
      { ...CARDS, humanTelegramIds: [OWNER, "43"] },
      { ...CARDS, humanTelegramIds: [] },
      { ...CARDS, permissionTelegramUserIds: ["7"] },
      { ...CARDS, telegramApprovalCards: false },
    ]) {
      await setup({ ...approvals, mcpImportProposals: true })
      expect((await propose({ url: upstreamUrl })).body.error).toBe("card_unavailable")
      expect(engine.list()).toHaveLength(0)
      bridge.stop()
      engine.dispose()
    }
    await setup({ ...CARDS, mcpImportProposals: true })
    const { body } = await propose({ url: upstreamUrl })
    expect(await approve(body.requestId, "43")).toMatchObject({ ok: false })
    expect(engine.get(body.requestId)!.status).toBe("pending")
    expect(engine.ownerPresence(body.requestId)).toBeUndefined()
  })

  it("refuses a caller that is not the operator or a verified session, before any card or hash", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    for (const caller of [
      { kind: "anonymous" },
      { kind: "claim", claimedSessionId: "sess_claimed" },
      { kind: "scope" },
      { kind: "paired", origin: "paired:x" },
      { kind: "app", appId: "a", sessionId: "s" },
      { kind: "app-device", appId: "a", deviceId: "d", grantId: "g" },
      { kind: "invalid", of: "session-token" },
    ] satisfies CallerProof[]) {
      proof = caller
      const { status, body } = await propose({ url: upstreamUrl })
      expect([status, body.error], caller.kind).toEqual([403, "verified_caller_required"])
      expect(Object.keys(body).sort()).toEqual(["error", "message"])
    }
    expect(engine.list()).toHaveLength(0)
    expect(cards()).toHaveLength(0)
  })

  it("says on the card and in the log who asked", async () => {
    const logged: string[] = []
    const spy = vi.spyOn(console, "warn").mockImplementation((...a) => void logged.push(a.map(String).join(" ")))
    await setup({ ...CARDS, mcpImportProposals: true })
    proof = { kind: "session", sessionId: "sess_asker" }
    const { body } = await propose({ url: upstreamUrl })
    expect((await cardFor()).text).toContain("Asked by: an agent session of this daemon (sess_asker).")
    expect(engine.get(body.requestId)!.requestedBy).toEqual({ sessionId: "sess_asker" })
    expect(logged.join("\n")).toContain(`proposal ${body.requestId} opened, asked by an agent session of this daemon (sess_asker)`)
    spy.mockRestore()
  })

  it("keeps the kind to itself: no other caller can open a card of this kind", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    expect(() => engine.request({ kind: "mcp-import", title: "x", preview: { act: "a", block: "b" }, payload: {} }, { operator: true })).toThrowError(/reserved/)
  })

  it("produces the owner presence on the owner's own approval, and nothing else can make one", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const { body } = await propose({ url: upstreamUrl })
    await approve(body.requestId)
    const presence = engine.ownerPresence(body.requestId)!
    expect(isOwnerPresence(presence)).toBe(true)
    expect(presence).toMatchObject({ requestId: body.requestId, payloadHash: engine.get(body.requestId)!.payloadHash })
    expect(isOwnerPresence({ ...presence })).toBe(false)
    expect(isOwnerPresence(true)).toBe(false)
    expect(() => JSON.stringify(presence)).toThrowError(/not serialisable/)
    expect(() => claimOwnerPresenceIssuer()).toThrowError(/approvals engine/)
  })

  it("gives no owner presence for another personal request, even with the same payload", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const { body } = await propose({ url: upstreamUrl })
    const other = engine.request(
      { kind: "question", title: "A question", preview: { summary: "ok?" }, payload: engine.getPayload(body.requestId), intake: { operationId: "op_other", personal: true } },
      { sessionId: "sess_other" },
    )
    expect(other.payloadHash).toBe(engine.get(body.requestId)!.payloadHash)
    expect(await approve(other.id)).toMatchObject({ ok: true, status: "approved" })
    expect(engine.ownerPresence(other.id)).toBeUndefined()
  })

  it("shows by its code what could be read as something else, and hashes the request unchanged", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const odd = join(dir, "server (v\u0435rified)  x")
    await writeFile(odd, "#!/bin/sh\n")
    await chmod(odd, 0o755)
    const lookalike = "https://mcp.n\u043Etion.com/mcp"
    const padded = `x${" ".repeat(300)}Allowed tools: none`
    const { body } = await propose({ command: odd, alias: "odd", args: [lookalike, padded, "C:\\u043e"] })
    const { text } = await cardFor()
    const shownPath = `"${dir}/server (v\\u0435rified)\\u0020\\u0020x"`
    const shownArgs = ['"https://mcp.n\\u043etion.com/mcp"', `"x${"\\u0020".repeat(300)}Allowed tools: none"`, '"C:\\\\u043e"']
    expect(text).toContain(`Program: ${shownPath}\n`)
    shownArgs.forEach((shown, i) => expect(text).toContain(`Argument ${i + 1}: ${shown}\n`))
    expect(text).not.toContain("\u043E")
    expect(text).not.toContain("\u0435")
    expect((text as string).split("\n").some(line => / {3,}/.test(line))).toBe(false)
    const serialised = JSON.stringify({
      v: 1, alias: "odd", transport: "stdio", command: odd, args: [lookalike, padded, "C:\\u043e"],
      allowTools: null, envNames: [], headerNames: [], readOnly: false,
    })
    expect(body.contentHash).toBe(importContentHash(serialised))
    expect(text).toContain(`SHA-256: ${body.contentHash}`)

    // The same quoting where a name says where its value goes.
    await propose({ command: odd, alias: "odd2", args: ["a   b", lookalike], envNames: ["A_NAME"] })
    expect((await cardFor(2)).text).toContain(`  goes to: ${shownPath} "a\\u0020\\u0020\\u0020b" ${shownArgs[0]}\n`)
    // Written out, a content can stop fitting: it is then refused, not cut.
    expect((await propose({ command: odd, alias: "odd3", args: [padded], envNames: ["A_NAME"] })).body.error).toBe("content_too_large")
  })

  const session = (sessionId: string): CallerProof => ({ kind: "session", sessionId })
  const askAs = async (caller: CallerProof, alias: string) => {
    proof = caller
    return propose({ url: upstreamUrl, alias })
  }

  it("counts sessions apart, so they never use up the operator's waiting proposals", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const ask = async (caller: CallerProof, alias: string) => (await askAs(caller, alias)).status
    const first: number[] = []
    for (let i = 0; i < 5; i++) first.push(await ask(session("a"), `a${i}`))
    expect(first).toEqual([201, 201, 429, 429, 429])
    expect([await ask(session("b"), "b1"), await ask(session("b"), "b2"), await ask(session("c"), "c1")]).toEqual([201, 201, 429])
    for (let i = 0; i < 5; i++) expect(await ask({ kind: "operator" }, `o${i}`)).toBe(201)
    expect(await ask({ kind: "operator" }, "o5")).toBe(429)
  })

  it("counts the cards sent over a window, so proposing and cancelling in a loop stops sending them", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const loop = async (caller: CallerProof, times: number, prefix: string) => {
      const statuses: number[] = []
      for (let i = 0; i < times; i++) {
        const { status, body } = await askAs(caller, `${prefix}${i}`)
        statuses.push(status)
        if (status === 201) await engine.cancel(body.requestId, "sessionId" in caller ? { sessionId: caller.sessionId } : { operator: true })
        else expect(body.error).toBe("too_many_cards")
      }
      return statuses
    }
    expect(await loop(session("a"), 6, "a")).toEqual([201, 201, 201, 201, 429, 429])
    expect(await loop(session("b"), 5, "b")).toEqual([201, 201, 201, 201, 429])
    // All sessions together: 8. The operator keeps its own share of 10.
    expect(await loop(session("c"), 1, "c")).toEqual([429])
    expect(await loop({ kind: "operator" }, 11, "o")).toEqual([...Array<number>(10).fill(201), 429])
    await cardFor(18)

    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + MCP_IMPORT_CARD_WINDOW_MS + 1_000)
    try {
      expect(await loop(session("a"), 1, "again")).toEqual([201])
    } finally {
      later.mockRestore()
    }
  })

  it("does not let a session propose a refused content again before the delay", async () => {
    await setup({ ...CARDS, mcpImportProposals: true })
    const { body } = await askAs(session("a"), "same")
    await cardFor()
    expect(await approve(body.requestId, OWNER, "deny")).toMatchObject({ ok: true, status: "denied" })

    const again = await askAs(session("a"), "same")
    expect([again.status, again.body.error]).toEqual([429, "recently_refused"])
    expect(again.body.message).toContain("propose it again in 10 min")
    expect(engine.list()).toHaveLength(1)
    expect(cards()).toHaveLength(1)

    expect((await askAs(session("a"), "other")).status).toBe(201)
    expect((await askAs(session("b"), "same")).status).toBe(201)

    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + MCP_IMPORT_REFUSED_DELAY_MS + 1_000)
    try {
      expect((await askAs(session("a"), "same")).status).toBe(201)
    } finally {
      later.mockRestore()
    }
  })

  it("gives a name no standing from the daemon's environment", async () => {
    vi.stubEnv(ENV_NAME, ENV_VALUE)
    const logged: string[] = []
    const spies = (["log", "warn", "error", "info", "debug"] as const).map(m => vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.map(String).join(" "))))
    try {
      await setup({ ...CARDS, mcpImportProposals: true })
      const { body } = await propose({ command: program, envNames: [ENV_NAME] })
      const card = await cardFor()
      expect(card.text).toContain(`Variable ${ENV_NAME}\n  goes to: ${program}\n  value to provide yourself, kept in the system keychain`)
      await approve(body.requestId)

      // What the commit step reads: this request's namespace, which holds nothing.
      const read: string[] = []
      const resolution = await resolveConsentSecrets(body.requestId, [ENV_NAME], async ref => void read.push(ref))
      expect(resolution).toEqual({ ok: false, missing: [ENV_NAME] })
      expect(read).toEqual([`agentproto/mcp-consent/${body.requestId}/${ENV_NAME}`])
      // A value stored for another request is not read either.
      const other = new Map([[consentSecretRef("appr_other", ENV_NAME), "stored"]])
      expect(await resolveConsentSecrets(body.requestId, [ENV_NAME], async ref => other.get(ref))).toMatchObject({ ok: false })

      const written: string[] = []
      for (const root of [dir, process.env.HOME!]) {
        for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
          if (entry.isFile()) written.push(await readFile(join(entry.parentPath, entry.name), "utf8"))
        }
      }
      expect(written.length).toBeGreaterThan(0)
      for (const text of [JSON.stringify(sent), JSON.stringify(engine.list()), ...written, ...logged]) expect(text).not.toContain(ENV_VALUE)
    } finally {
      spies.forEach(s => s.mockRestore())
      vi.unstubAllEnvs()
    }
  })
})

describe("the route on a real gateway", () => {
  it("judges the caller with the daemon's own proof: anonymous is refused, the operator goes on", async () => {
    await mkdir(join(process.env.HOME!, ".agentproto"), { recursive: true })
    await writeFile(join(process.env.HOME!, ".agentproto", "config.json"), JSON.stringify({ approvals: { mcpImportProposals: true } }))
    ensureOperatorCredentialFile()
    const workspace = await mkdtemp(join(tmpdir(), "d5-ws-"))
    const probe = createServer()
    const port = Number(new URL(await listen(probe)).port)
    await new Promise(done => probe.close(done))
    const gw = await createGateway({ workspace, specs: [], port, boot: false, persist: false, token: "d5-daemon-token" })
    try {
      const url = `${gw.url}${MCP_IMPORT_PROPOSE_PATH}`
      const body = JSON.stringify({ url: "https://mcp.example.com/mcp" })
      const ask = async (headers: Record<string, string>) => {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })
        return [res.status, ((await res.json()) as { error: string }).error]
      }
      const bearer = { authorization: "Bearer d5-daemon-token" }
      expect(await ask({})).toEqual([401, "sessions_unauthorized"])
      // The daemon bearer alone proves no one.
      expect(await ask(bearer)).toEqual([403, "verified_caller_required"])
      // No owner is declared here: the operator is let through the caller check and stops at the card.
      expect(await ask({ ...bearer, ...operatorCredentialHeaders({ url, method: "POST", body, env: {} }) })).toEqual([409, "card_unavailable"])
    } finally {
      await gw.stop().catch(() => {})
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
