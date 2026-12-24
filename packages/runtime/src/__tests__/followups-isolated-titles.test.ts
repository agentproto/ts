/**
 * The titles an approval leaves in places many readers share (the follow-up ledger, a session's waiting list) while the app that asked
 * is served on its own origin: neutral at the moment they are written, and neutralised for the lines written before the app was isolated.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { heldApprovalSources } from "../approvals/isolated-view.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { installIsolation } from "../apps/isolated/reach.js"
import { readIsolationSetting } from "../apps/isolated/settings.js"
import { isolationInputOf } from "../http/edge.js"
import { createFollowupLedger, wireApprovalProjection, type ApprovalProjection, type FollowupLedger } from "../followups/index.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { buildWaitingOnIndex } from "../sessions/waiting-on.js"

const RULES = "@acme/rules-desk"
const OTHER = "@acme/other-desk"
const TITLE = "Send the invoice of ACME"
const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }
const registry = {
  getApp: (id: string) => ([RULES, OTHER].includes(id) ? {} : undefined),
  getRun: () => undefined,
  listApps: () => [{ appId: RULES, dir: "/apps/rules" }, { appId: OTHER, dir: "/apps/other" }],
}
const isolate = (ids: string[] = [RULES]): void => { restores.push(installIsolation(isolationInputOf(registry, { setting: readIsolationSetting({ isolated: ids }) }))) }

let approvalsHome: string
let followupsHome: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let ledger: FollowupLedger
let projection: ApprovalProjection | undefined
const restores: Array<() => void> = []

const boot = (): void => {
  projection?.dispose()
  ledger = createFollowupLedger({ homeDir: followupsHome })
  projection = wireApprovalProjection({ ledger, approvals: engine, sessionEvents: bus, agentIdOfSession: id => (id === "sess_1" ? "Ops" : undefined) })
  projection.reconcile()
}
const ask = (extra: { appId?: string } = {}) => engine.request({ kind: "send", title: TITLE, preview: {}, payload: { n: 1 }, ...extra }, { sessionId: "sess_1" })
const titles = (): string[] => ledger.list({ includeClosed: true }).map(f => f.title)
const everything = (): string => JSON.stringify(ledger.list({ includeClosed: true }))

beforeEach(() => {
  approvalsHome = mkdtempSync(join(tmpdir(), "fu-iso-appr-"))
  followupsHome = mkdtempSync(join(tmpdir(), "fu-iso-ledger-"))
  bus = createSessionEventBus()
  engine = createApprovalsEngine({ homeDir: approvalsHome, sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
})
afterEach(() => {
  projection?.dispose()
  projection = undefined
  engine.dispose()
  while (restores.length) restores.pop()!()
  rmSync(approvalsHome, { recursive: true, force: true })
  rmSync(followupsHome, { recursive: true, force: true })
})

describe("the follow-up ledger", () => {
  it("with no app isolated, the wait and the act-on-yes commitment carry the title, as before", async () => {
    boot()
    const apr = ask({ appId: RULES })
    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(titles().sort()).toEqual([`Act on the yes to: ${TITLE}`, TITLE].sort())
  })

  it("an app that is not isolated, and a request of no app, keep their titles while another app is isolated", async () => {
    isolate()
    boot()
    ask({ appId: OTHER })
    ask()
    expect(titles()).toEqual([TITLE, TITLE])
  })

  it("a request of an isolated app is written with a neutral title, in the wait and in the commitment that follows a yes", async () => {
    isolate()
    boot()
    const apr = ask({ appId: RULES })
    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(titles().sort()).toEqual([`Act on the yes to: approval ${apr.id}`, `approval ${apr.id}`].sort())
    expect(everything()).not.toContain("ACME")
  })

  it("lines written before the app was isolated are neutralised at the next start, and stay so on disk", async () => {
    boot()
    const decided = ask({ appId: RULES })
    await engine.decideByChannel(decided.id, "approve", WEB_CLICK_CHANNEL, evidence)
    ask({ appId: RULES })
    const kept = ask({ appId: OTHER })
    expect(everything()).toContain("ACME")
    isolate()
    boot()
    // Only the wait of the app that is not isolated still says what it is.
    expect(titles().filter(t => t.includes("ACME"))).toEqual([TITLE])
    expect(ledger.list({ kind: "wait" }).find(f => f.subject?.ref === kept.id)?.title).toBe(TITLE)
    expect((readFileSync(join(followupsHome, "ledger.json"), "utf8").match(/ACME/g) ?? []).length).toBe(1)
    // A second start changes nothing more.
    boot()
    expect((JSON.stringify(ledger.list({ includeClosed: true })).match(/ACME/g) ?? []).length).toBe(1)
  })
})

describe("a session's waiting list", () => {
  const labelsOf = (): Array<string | undefined> => {
    const index = buildWaitingOnIndex({ listHeldApprovals: heldApprovalSources(() => engine.list({ status: "pending" })) }, {})
    return [...index.get("sess_1") ?? []].map(ref => ref.label)
  }
  it("names a request of an isolated app by its id, and any other by its title; with no app isolated, by its title", () => {
    const own = ask({ appId: RULES })
    ask({ appId: OTHER })
    ask()
    expect(labelsOf()).toEqual([TITLE, TITLE, TITLE])
    isolate()
    expect(labelsOf().sort()).toEqual([TITLE, TITLE, `Approval ${own.id}`].sort())
  })
  it("is the one the daemon installs", () => {
    expect(readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8")).toContain('listHeldApprovals = heldApprovalSources(() => approvalsEngine.list({ status: "pending" }))')
  })
})
