/**
 * A panel that must be served on its own origin is not an app of the operator's setting. Its presence closes nothing "in doubt" for the others:
 * every door that closes while some app is isolated answers exactly as it does with no panel, and a setting that cannot be read still closes all.
 */
import type { IncomingMessage } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { isolationInputOf, isolatedIdsOf, settingIdsOf, type IsolationInput } from "../../../http/edge.js"
import { outputOwner } from "../../../workflows/routine-job-app.js"
import { APP_DOORS, anyIsolated, appDoorRefusal, earlyInstallRefusal, installIsolation, installRefusal, installRoutines, isolatedAppRefusal, runWithReach } from "../reach.js"
import { readIsolationSetting } from "../settings.js"
import { runWithProof } from "../../../operator-proof/context.js"
import type { CallerProof } from "../../../operator-proof/caller.js"

const PANEL = "@acme/panel-desk"
const RULES = "@acme/rules-desk"
const PORT = 4711
const registry = { getApp: (id: string) => ([PANEL, RULES].includes(id) ? {} : undefined) }
const mk = (setting: unknown, withPanel: boolean): IsolationInput => isolationInputOf(registry, { setting: readIsolationSetting(setting), ...(withPanel ? { required: [PANEL] } : { required: [] }) })
const req = (origin?: string) => ({ headers: origin === undefined ? {} : { origin }, socket: { localPort: PORT } }) as unknown as IncomingMessage
const anonymous: CallerProof = { kind: "anonymous" }
const operator: CallerProof = { kind: "operator" }
const asRequest = <T>(origin: string | undefined, proof: CallerProof, fn: () => T): T => runWithReach(req(origin), () => runWithProof({ current: () => proof }, fn))

let restore: (() => void) | undefined
const dirs: string[] = []
afterEach(() => { restore?.(); restore = undefined; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

/** Everything that closes on doubt, answered under one installed input and one routine lookup state. */
function snapshot(input: IsolationInput, settled: boolean): string[] {
  const restoreIso = installIsolation(input)
  const restoreRoutines = installRoutines({ appsOfRoutine: () => [], appsOfJob: () => [], routineOfJob: () => undefined, settled: () => settled, jobOf: () => undefined })
  const dir = mkdtempSync(join(tmpdir(), "panel-required-"))
  dirs.push(dir)
  const out: string[] = []
  try {
    out.push(`any ${anyIsolated()}`)
    const args = { appId: "@acme/plain", appRunId: "run-x", runId: "run-x", dir, path: join(dir, "not-an-app-folder"), ref: "plain/nightly", jobId: "job-x", apps: "*", callerAppId: "@acme/plain", workflowId: "wf" }
    for (const tool of Object.keys(APP_DOORS)) {
      for (const origin of [undefined, "http://evil.example"]) {
        for (const [name, proof] of [["anonymous", anonymous], ["operator", operator]] as const) {
          out.push(`${tool} ${origin ?? "none"} ${name} ${asRequest(origin, proof, () => appDoorRefusal(tool, args))?.code ?? "open"}`)
        }
      }
    }
    out.push(`owner-unknown-system ${JSON.stringify(outputOwner("job-x", { createdBy: { kind: "system" }, label: "routine:plain/nightly" } as never, { appsOfJob: () => [], settled: () => settled }))}`)
    out.push(`owner-gone ${JSON.stringify(outputOwner("job-x", undefined, { appsOfJob: () => [], settled: () => settled }))}`)
    out.push(`plain-app ${asRequest("http://evil.example", anonymous, () => isolatedAppRefusal("@acme/plain")?.code ?? "open")}`)
  } finally { restoreRoutines(); restoreIso() }
  return out
}

describe("a required panel does not make the others' doors close on doubt", () => {
  it("with an empty setting, every door answers as with no panel, whether the routines are settled or not", () => {
    for (const settled of [true, false]) expect(snapshot(mk(undefined, true), settled), `settled ${settled}`).toEqual(snapshot(mk(undefined, false), settled))
    expect(snapshot(mk({ isolated: [] }, true), false)).toEqual(snapshot(mk({ isolated: [] }, false), false))
  })
  it("the manifest that cannot be read is judged as with no panel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-required-"))
    dirs.push(dir)
    for (const [origin, proof] of [["http://evil.example", anonymous], [undefined, operator], [undefined, anonymous]] as const) {
      const answers: Array<string | undefined> = []
      for (const withPanel of [true, false]) {
        const r = installIsolation(mk(undefined, withPanel))
        try { answers.push(await asRequest(origin, proof, () => earlyInstallRefusal(dir, () => undefined))) } finally { r() }
      }
      expect(answers[0], `${origin} ${proof.kind}`).toBe(answers[1])
      expect(answers[0]).toBeUndefined()
    }
  })
  it("with a setting that cannot be read, everything stays closed, with or without a panel", () => {
    const withPanel = snapshot(mk({ isolated: "nope" }, true), false)
    expect(withPanel).toEqual(snapshot(mk({ isolated: "nope" }, false), false))
    expect(withPanel).toContain("any true")
    expect(withPanel.filter(l => /evil\.example (anonymous|operator) app_isolated$/.test(l)).length).toBeGreaterThan(10)
  })
  it("with an app in the setting, the panel changes nothing for the others' doors", () => {
    expect(snapshot(mk({ isolated: [RULES] }, true), false)).toEqual(snapshot(mk({ isolated: [RULES] }, false), false))
  })
  it("a panel the operator also wrote in the setting is not counted as an app of the setting; the other apps there are", () => {
    expect(settingIdsOf(mk({ isolated: [PANEL] }, true))).toEqual([])
    expect(settingIdsOf(mk({ isolated: [PANEL, RULES] }, true))).toEqual([RULES])
    expect(snapshot(mk({ isolated: [PANEL] }, true), false)).toEqual(snapshot(mk(undefined, false), false))
    expect(snapshot(mk({ isolated: [PANEL] }, true), true)).toEqual(snapshot(mk(undefined, false), true))
    // It stays on its own host: the edge's list still holds it once.
    expect(isolatedIdsOf(mk({ isolated: [PANEL] }, true))).toEqual([PANEL])
  })
  it("an old name of the panel is filtered like its current name", () => {
    const NEW = "@agentproto/session-chat"
    const OLD = "@agentik/session-chat"
    const reg = { getApp: (id: string) => ([NEW, RULES].includes(id) ? {} : undefined) }
    const input = isolationInputOf(reg, { setting: readIsolationSetting({ isolated: [OLD, RULES] }), required: [NEW] })
    expect(settingIdsOf(input)).toEqual([RULES])
    const other = isolationInputOf(reg, { setting: readIsolationSetting({ isolated: [NEW] }), required: [OLD] })
    expect(settingIdsOf(other)).toEqual([])
  })
  it("the panel itself is still covered where a door names it: refused to a page, not installable, listed with the edge's ids", () => {
    restore = installIsolation(mk(undefined, true))
    expect(asRequest("http://evil.example", operator, () => isolatedAppRefusal(PANEL))).toBeDefined()
    expect(asRequest("http://evil.example", operator, () => appDoorRefusal("app_data_read", { appId: PANEL }))).toBeDefined()
    expect(installRefusal(PANEL, "/x", undefined)).toMatch(/app_isolated/)
    expect(isolatedIdsOf(mk(undefined, true))).toEqual([PANEL])
    expect(settingIdsOf(mk(undefined, true))).toEqual([])
    expect(settingIdsOf(mk({ isolated: [RULES] }, true))).toEqual([RULES])
    expect(settingIdsOf(mk({ isolated: "nope" }, true))).toEqual([])
  })
})
