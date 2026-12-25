import type { IncomingMessage } from "node:http"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { isolationInputOf } from "../../../http/edge.js"
import { outsideProof, runWithProof } from "../../../operator-proof/context.js"
import type { CallerProof } from "../../../operator-proof/caller.js"
import { withRunApp } from "../../../orchestration/run-launchers-context.js"
import { withReservedActCounting } from "../../../operator-proof/reserved-acts.js"
import { APP_DOORS, appDoorRefusal, earlyInstallRefusal, hideIsolatedRuns, installRefusal, installRoutines, installRunApps, installIsolation, isolatedAppRefusal, runWithReach } from "../reach.js"
import { labelOfApp, readIsolationSetting } from "../settings.js"
import { installAppSessionSource } from "../../session-refusals/lookup.js"
import { boundaryMeta } from "../../boundary.js"

const RULES = "@acme/rules-desk"
const OTHER = "@acme/other-desk"
const PORT = 4711
const registry = {
  getApp: (id: string) => ([RULES, OTHER, "@agentproto/session-chat"].includes(id) ? {} : undefined),
  getRun: (id: string) => (id === "run-1" ? { appId: RULES } : undefined),
  listApps: () => [{ appId: RULES, dir: "/apps/rules" }, { appId: OTHER, dir: "/apps/other" }],
}
const input = (ids: unknown) => isolationInputOf(registry, { setting: readIsolationSetting({ isolated: ids }) })
const own = (id: string) => `http://${labelOfApp(id)}.localhost:${PORT}`
const req = (origin?: string) => ({ headers: origin === undefined ? {} : { origin }, socket: { localPort: PORT } }) as unknown as IncomingMessage
const proofs: Record<string, CallerProof> = {
  operator: { kind: "operator" }, session: { kind: "session", sessionId: "s1" },
  claim: { kind: "claim", claimedSessionId: "s1" }, anonymous: { kind: "anonymous" }, scope: { kind: "scope" },
  paired: { kind: "paired", origin: "paired:abc" }, invalid: { kind: "invalid", of: "operator-proof" },
}
/** Run `fn` as one request: an `Origin` or none, and a proof. */
const asRequest = <T>(origin: string | undefined, proof: CallerProof | undefined, fn: () => T): T =>
  runWithReach(req(origin), () => (proof ? runWithProof({ current: () => proof }, fn) : fn()))

let restore: (() => void) | undefined
afterEach(() => { restore?.(); restore = undefined })
const isolate = (ids: unknown = [RULES]) => { restore = installIsolation(input(ids)) }
const refused = (id: string) => isolatedAppRefusal(id) !== undefined

describe("the doors of an app served on its own origin", () => {
  it("with an Origin, only its own origin passes, whatever the proof (a page never speaks for an operator or a session)", () => {
    isolate()
    for (const [name, proof] of Object.entries(proofs)) {
      expect(asRequest(own(RULES), proof, () => refused(RULES)), `own origin, ${name}`).toBe(false)
      for (const origin of [own(OTHER), `http://127.0.0.1:${PORT}`, "http://evil.example", "null", own(RULES).replace("http", "https")]) {
        expect(asRequest(origin, proof, () => refused(RULES)), `${origin}, ${name}`).toBe(true)
      }
    }
  })
  it("with no Origin, a proven operator or a proven session passes; a token of an app, a claim, a scope, a device, nothing and a wrong proof do not", () => {
    isolate()
    for (const [name, proof] of Object.entries(proofs)) {
      expect(asRequest(undefined, proof, () => refused(RULES)), name).toBe(name !== "operator" && name !== "session")
    }
    expect(asRequest(undefined, undefined, () => refused(RULES))).toBe(true)
  })
  it("with no request at all: refused, but for the app itself as the owner of the run the call belongs to", () => {
    isolate()
    expect(refused(RULES)).toBe(true)
    expect(withRunApp(RULES, () => refused(RULES))).toBe(false)
    expect(withRunApp(OTHER, () => refused(RULES))).toBe(true)
    expect(withRunApp(undefined, () => refused(RULES))).toBe(true)
  })
  it("a step of a run never inherits the request that started it", () => {
    isolate()
    expect(asRequest(own(RULES), proofs.operator, () => withRunApp(OTHER, () => refused(RULES)))).toBe(true)
    expect(asRequest(undefined, proofs.operator, () => withRunApp(OTHER, () => refused(RULES)))).toBe(true)
  })
  it("an app that is not served on its own origin is reached as before, from anywhere", () => {
    isolate()
    for (const [name, proof] of Object.entries(proofs)) {
      for (const origin of [undefined, "http://evil.example", own(RULES)]) expect(asRequest(origin, proof, () => refused(OTHER)), `${origin} ${name}`).toBe(false)
    }
    expect(refused(OTHER)).toBe(false)
  })
  it("an empty list changes nothing, whoever asks and whatever the tool", () => {
    for (const ids of [[], "absent"]) {
      restore?.(); restore = installIsolation(ids === "absent" ? isolationInputOf(registry, { setting: readIsolationSetting({}) }) : input(ids))
      for (const tool of Object.keys(APP_DOORS)) {
        for (const origin of [undefined, "http://evil.example"]) {
          expect(asRequest(origin, proofs.anonymous, () => appDoorRefusal(tool, { appId: RULES, appRunId: "run-1", dir: "/apps/rules", apps: [RULES], callerAppId: RULES })), `${tool} ${origin}`).toBeUndefined()
        }
      }
      expect(refused(RULES)).toBe(false)
    }
  })
  it("a setting that could not be read closes the doors to every app", () => {
    restore = installIsolation(isolationInputOf(registry, { setting: readIsolationSetting({ isolated: "nope" }) }))
    expect(asRequest(undefined, proofs.operator, () => refused(OTHER))).toBe(true)
  })
  it("an old name of the app is the app", () => {
    restore = installIsolation(input(["@agentproto/session-chat"]))
    expect(asRequest("http://evil.example", proofs.operator, () => refused("@agentik/session-chat"))).toBe(true)
  })
})

describe("the tools", () => {
  const evil = "http://evil.example"
  it("every tool that names an app by id, run, folder or list is judged on that app", () => {
    isolate()
    const ask = (tool: string, args: Record<string, unknown>) => asRequest(evil, proofs.session, () => appDoorRefusal(tool, args))
    const cases: Array<[string, Record<string, unknown>]> = [
      ["app_tool_call", { appId: RULES }], ["app_call", { appId: RULES }], ["app_call", { appId: OTHER, callerAppId: RULES }],
      ["app_data_read", { appId: RULES }], ["app_data_write", { appId: RULES }], ["app_data_list", { appId: RULES }],
      ["app_data_migrate", { appId: RULES }], ["app_data_relocate", { appId: RULES }], ["app_external_list", { appId: RULES }],
      ["app_external_read", { appId: RULES }], ["app_link_mint", { appId: RULES }], ["app_apply", { appId: RULES }],
      ["app_unapply", { appId: RULES }], ["app_uninstall", { appId: RULES }], ["app_resync", { appId: RULES }], ["app_setup_run", { appId: RULES }], ["app_setup_status", { appId: RULES }], ["app_run", { appId: RULES }],
      ["app_status", { appRunId: "run-1" }], ["app_stop", { appRunId: "run-1" }], ["app_state_get", { appId: RULES }],
      ["app_state_list", { appId: RULES }], ["app_state_append", { appId: RULES }], ["app_artifact_get", { appId: RULES }],
      ["app_skill_get", { appId: RULES }], ["app_updates", { appId: RULES }], ["approval_request", { appId: RULES }],
      ["device_offer", { apps: [OTHER, RULES] }], ["app_tunnel", { dir: "/apps/rules" }],
    ]
    for (const [tool, args] of cases) {
      expect(ask(tool, args)?.code, tool).toBe("app_isolated")
      expect(asRequest(evil, proofs.session, () => appDoorRefusal(tool, tool === "app_tunnel" ? { dir: "/apps/other" } : { ...args, appId: OTHER, appRunId: "nope", apps: [OTHER], callerAppId: OTHER })), `${tool} on another app`).toBeUndefined()
    }
  })
  it("app_tunnel on an app served on its own origin is refused to everyone, an operator included", () => {
    isolate()
    for (const proof of Object.values(proofs)) expect(asRequest(undefined, proof, () => appDoorRefusal("app_tunnel", { dir: "/apps/rules" }))?.code).toBe("app_isolated")
    expect(appDoorRefusal("app_tunnel", { dir: "/apps/other" })).toBeUndefined()
  })
  it("a tool that is not a door answers as before", () => {
    isolate()
    for (const tool of ["app_list", "app_catalog", "mcp_imported_call", "created_tool_call", "session_list"]) {
      expect(asRequest(evil, proofs.anonymous, () => appDoorRefusal(tool, { appId: RULES })), tool).toBeUndefined()
    }
  })
  it("the refusal comes before the handler, so before an approval, a job or a start; one code, no token, no internal detail", async () => {
    isolate()
    const calls: string[] = []
    const server = { tool: (name: string, _d: string, handler: (a: unknown) => unknown) => { calls.push(`registered ${name}`); handlers.set(name, handler) } }
    const handlers = new Map<string, (a: unknown) => unknown>()
    const wrapped = withReservedActCounting(server as never) as unknown as { tool: (n: string, d: string, h: (a: unknown) => unknown) => void }
    wrapped.tool("app_call", "d", async () => { calls.push("handler"); return { content: [] } })
    const out = (await asRequest(evil, proofs.session, () => handlers.get("app_call")!({ appId: RULES, tool: "x" }))) as { isError: boolean; content: { text: string }[] }
    expect(calls).toEqual(["registered app_call"])
    expect(out.isError).toBe(true)
    const body = JSON.parse(out.content[0]!.text) as Record<string, string>
    expect(Object.keys(body).sort()).toEqual(["error", "message"])
    expect(body.error).toBe("app_isolated")
    expect(JSON.stringify(body)).not.toMatch(/token|proof|session|label|localhost/i)
    await asRequest(undefined, proofs.operator, () => handlers.get("app_call")!({ appId: RULES, tool: "x" }))
    expect(calls).toEqual(["registered app_call", "handler"])
  })
})

describe("what outlives a request leaves its context, and the runs of an isolated app are not listed to a caller that may not reach it", () => {
  it("a function run outside the proof is outside the reach too: the operator's request does not carry over", () => {
    isolate()
    // Inside the request of a proven operator with no Origin the app is reached; what the request leaves behind is not.
    expect(asRequest(undefined, proofs.operator, () => refused(RULES))).toBe(false)
    expect(asRequest(undefined, proofs.operator, () => outsideProof(() => refused(RULES)))).toBe(true)
    expect(asRequest(own(RULES), proofs.operator, () => outsideProof(() => refused(RULES)))).toBe(true)
  })
  it("hideIsolatedRuns keeps the runs of other apps and of no app, and the runs of an isolated app only for a caller that reaches it", () => {
    isolate()
    const runs = [{ runId: "a", appId: RULES }, { runId: "b", appId: OTHER }, { runId: "c" }]
    expect(asRequest("http://evil.example", undefined, () => hideIsolatedRuns(runs).map(r => r.runId))).toEqual(["b", "c"])
    expect(asRequest(undefined, proofs.operator, () => hideIsolatedRuns(runs).map(r => r.runId))).toEqual(["a", "b", "c"])
    expect(asRequest(own(RULES), proofs.anonymous, () => hideIsolatedRuns(runs).map(r => r.runId))).toEqual(["a", "b", "c"])
    expect(hideIsolatedRuns(runs).map(r => r.runId)).toEqual(["b", "c"])
  })
})

describe("the event log of a run follows the run", () => {
  it("run_events is refused for a page, with the run of an isolated app, and open for a run of no app", () => {
    isolate()
    const undo = installRunApps(id => (id === "run-1" ? RULES : undefined))
    try {
    expect(asRequest("http://evil.example", undefined, () => appDoorRefusal("run_events", { runId: "run-1" }))?.code).toBe("app_isolated")
    expect(asRequest(undefined, proofs.operator, () => appDoorRefusal("run_events", { runId: "run-1" }))).toBeUndefined()
    expect(asRequest("http://evil.example", undefined, () => appDoorRefusal("run_events", { runId: "other" }))).toBeUndefined()
    } finally { undo() }
  })
})

describe("the routines and jobs of an app are judged on the app they were made for", () => {
  const lookup = (settled: boolean) => ({ appsOfRoutine: (ref: string) => (ref === `${RULES}/nightly` ? [RULES] : []), appsOfJob: (id: string) => (id === "job-1" ? [RULES] : []), routineOfJob: () => undefined, settled: () => settled, jobOf: () => undefined })
  it("routine_set_enabled, cron_update and cron_delete: a page is refused for the app's routine and job, an operator with no Origin is not, other jobs are unchanged", () => {
    isolate()
    const undo = installRoutines(lookup(true))
    try {
      const calls: Array<[string, Record<string, unknown>]> = [["routine_set_enabled", { ref: `${RULES}/nightly`, enabled: true }], ["cron_update", { jobId: "job-1", active: true }], ["cron_delete", { jobId: "job-1" }],
        ["cron_update", { id: "job-1", active: true }], ["cron_delete", { id: "job-1" }], ["cron_delete", { jobId: "other-job", id: "job-1" }]]
      for (const [tool, args] of calls) {
        expect(asRequest("http://evil.example", undefined, () => appDoorRefusal(tool, args))?.code, tool).toBe("app_isolated")
        expect(asRequest(undefined, proofs.operator, () => appDoorRefusal(tool, args)), tool).toBeUndefined()
      }
      expect(asRequest("http://evil.example", undefined, () => appDoorRefusal("cron_update", { jobId: "other-job" }))).toBeUndefined()
      expect(asRequest("http://evil.example", undefined, () => appDoorRefusal("routine_set_enabled", { ref: `${OTHER}/x` }))).toBeUndefined()
    } finally { undo() }
  })
  it("while the owners are not known and the setting cannot be read, every job is closed, an operator included", () => {
    restore = installIsolation(isolationInputOf(registry, { setting: readIsolationSetting({ isolated: "nope" }) }))
    const undo = installRoutines(lookup(false))
    try {
      expect(asRequest(undefined, proofs.operator, () => appDoorRefusal("cron_delete", { jobId: "any" }))?.code).toBe("app_isolated")
    } finally { undo() }
  })
  it("until the registrar's first pass is done, a page is refused for any job or routine while an app is isolated", () => {
    isolate()
    const undo = installRoutines(lookup(false))
    try {
      expect(asRequest("http://evil.example", undefined, () => appDoorRefusal("cron_update", { jobId: "unknown-job" }))?.code).toBe("app_isolated")
      expect(asRequest(undefined, proofs.operator, () => appDoorRefusal("cron_delete", { jobId: "unknown-job" }))).toBeUndefined()
    } finally { undo() }
  })
})

describe("the other doors named by the review", () => {
  it("device_offer with apps: * names every isolated app; an unreadable setting closes it too", () => {
    isolate()
    expect(asRequest("http://evil.example", undefined, () => appDoorRefusal("device_offer", { apps: "*" }))?.code).toBe("app_isolated")
    expect(asRequest(undefined, proofs.operator, () => appDoorRefusal("device_offer", { apps: "*" }))).toBeUndefined()
    restore?.(); restore = installIsolation(isolationInputOf(registry, { setting: readIsolationSetting({ isolated: "nope" }) }))
    expect(asRequest(undefined, proofs.operator, () => appDoorRefusal("device_offer", { apps: "*" }))?.code).toBe("app_isolated")
  })
  it("a step of a run that no app and no launcher owns still answers for the run, not for the request that started it", () => {
    isolate()
    expect(asRequest(undefined, proofs.operator, () => refused(RULES))).toBe(false)
    expect(asRequest(undefined, proofs.operator, () => withRunApp(undefined, () => refused(RULES)))).toBe(true)
    expect(asRequest(undefined, proofs.operator, () => withRunApp(RULES, () => refused(RULES)))).toBe(false)
  })
  it("a boot repair compares real paths: a trailing slash or a relative spelling of the installed folder is the same folder", () => {
    isolate()
    expect(installRefusal(RULES, "/apps/rules/", "/apps/rules")).toBeUndefined()
    expect(installRefusal(RULES, "/apps/rules/../rules", "/apps/rules")).toBeUndefined()
    expect(installRefusal(RULES, "/apps/other", "/apps/rules")).toMatch(/app_isolated/)
  })
  it("an install is judged on the id its manifest declares before anything is built", async () => {
    isolate()
    const dir = mkdtempSync(join(tmpdir(), "early-install-"))
    try {
      mkdirSync(join(dir, ".agentproto"))
      writeFileSync(join(dir, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: "${RULES}"\nui:\n  path: ui.html\n  build:\n    command: touch built\n---\n`)
      expect(await asRequest("http://evil.example", undefined, () => earlyInstallRefusal(dir, () => undefined))).toMatch(/app_isolated/)
      expect(await asRequest(undefined, proofs.operator, () => earlyInstallRefusal(dir, () => undefined))).toBeUndefined()
      // The id as the loader reads it, not as it is spelled: an escape or an anchor names the same app.
      for (const spelled of [`"@acme/rules\\u002ddesk"`, `&x "${RULES}"`, `'${RULES}'`]) {
        writeFileSync(join(dir, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: ${spelled}\n---\n`)
        expect(await asRequest("http://evil.example", undefined, () => earlyInstallRefusal(dir, () => undefined)), spelled).toMatch(/app_isolated/)
      }
      // A manifest that cannot be read names no app: while one is isolated, only an operator installs it.
      writeFileSync(join(dir, ".agentproto", "APP.md"), `---\nid: [unclosed\n---\n`)
      expect(await asRequest("http://evil.example", undefined, () => earlyInstallRefusal(dir, () => undefined))).toMatch(/cannot be read/)
      expect(await asRequest(undefined, proofs.operator, () => earlyInstallRefusal(dir, () => undefined))).toBeUndefined()
      writeFileSync(join(dir, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: "${OTHER}"\n---\n`)
      expect(await asRequest("http://evil.example", undefined, () => earlyInstallRefusal(dir, () => undefined))).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it("a session of an app names an installed app by its old id too", () => {
    isolate()
    const meta = boundaryMeta({ appId: OTHER, root: "/apps/other", readOnly: [], writable: [], hidden: [], enforce: "best-effort" })
    const sessions = { get: (id: string) => (id === "of-other" ? { meta } : undefined) }
    installAppSessionSource({ sessions, declaringApp: () => undefined, appOfRun: () => undefined, appOfAppRun: () => undefined, isInstalled: () => true, maintenanceAppDir: () => undefined })
    const status = (appId: string) => asRequest(undefined, { kind: "session", sessionId: "of-other" }, () => appDoorRefusal("app_setup_status", { appId })?.code)
    for (const id of ["@agentproto/session-chat", "@agentik/session-chat"]) expect(status(id), id).toBeUndefined()
    for (const id of [RULES, "@acme/ghosts"]) expect(status(id), id).toBe("app_isolated")
    restore?.(); isolate(["@agentproto/session-chat"])
    for (const id of ["@agentproto/session-chat", "@agentik/session-chat"]) expect(status(id), `${id}, isolated`).toBe("app_isolated")
  })
  it("what a stop puts back is only its own installation", () => {
    const a = installIsolation(input([RULES]))
    const b = installIsolation(input([OTHER]))
    a()
    expect(isolatedAppRefusal(OTHER, {}) === undefined).toBe(false)
    b(); a()
    expect(isolatedAppRefusal(OTHER) === undefined).toBe(true)
  })
})
