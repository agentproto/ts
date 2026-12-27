/** The reads of one run or one session are open only for the route's own app, by the host's own records. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { boundaryMeta, buildAppBoundary } from "../../boundary.js"
import { installAppSessionSource } from "../../session-refusals/lookup.js"
import { decideOwnerTool, type OwnerAppFacts } from "../decide.js"
import { ownAppProblem } from "../own-app.js"

const APP = "@acme/app"
const OTHER = "@acme/other"
let base = ""
const rows = new Map<string, { meta?: Record<string, string> }>()
const meta = (appId: string, dir: string, data: string) => boundaryMeta(buildAppBoundary({ app: { appId, dir, dataDir: data } }))

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "owner-own-app-")))
  const dir = join(base, "app"), data = join(base, "data")
  mkdirSync(dir); mkdirSync(data)
  rows.clear()
  rows.set("sess_own", { meta: meta(APP, dir, data) })
  rows.set("sess_other", { meta: meta(OTHER, dir, data) })
  rows.set("sess_plain", {})
  installAppSessionSource({
    sessions: rows,
    declaringApp: () => undefined,
    isInstalled: id => id === APP || id === OTHER,
    appOfRun: id => (id === "run_own" ? APP : id === "run_other" ? OTHER : undefined),
    appOfAppRun: id => (id === "arun_own" ? APP : id === "arun_other" ? OTHER : undefined),
    maintenanceAppDir: () => undefined,
  })
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe("ownAppProblem", () => {
  it.each<[string, Record<string, unknown>]>([
    ["workflow_status", { runId: "run_own" }],
    ["workflow_artifact_get", { runId: "run_own", key: "k" }],
    ["app_status", { appRunId: "arun_own" }],
    ["agent_output", { sessionId: "sess_own" }],
    ["app_session_events", { sessionId: "sess_own" }],
    ["session_artifact_list", { sessionId: "sess_own" }],
  ])("lets %s %j through for the route's app", (tool, args) => {
    expect(ownAppProblem(tool, args, APP)).toBeUndefined()
  })

  it.each<[string, Record<string, unknown>]>([
    ["workflow_status", { runId: "run_other" }],
    ["workflow_status", { runId: "run_unknown" }],
    ["workflow_artifact_get", { runId: "run_other", key: "k" }],
    ["app_status", { appRunId: "arun_other" }],
    ["app_status", { appRunId: "arun_unknown" }],
    ["agent_output", { sessionId: "sess_other" }],
    ["agent_output", { sessionId: "sess_plain" }],
    ["agent_output", { sessionId: "sess_unknown" }],
    ["app_session_events", { sessionId: "sess_other" }],
    ["session_artifact_list", { sessionId: "sess_plain" }],
  ])("refuses %s %j: another app, no app, or unknown, with one answer", (tool, args) => {
    expect(ownAppProblem(tool, args, APP)).toBe("not_own_app")
  })

  it("refuses a call that names no run or session", () => {
    expect(ownAppProblem("workflow_status", {}, APP)).toBe("own_app_id_missing")
    expect(ownAppProblem("agent_output", { sessionId: "" }, APP)).toBe("own_app_id_missing")
  })

  it("judges nothing for a read that names no run or session", () => {
    expect(ownAppProblem("session_list", {}, APP)).toBeUndefined()
  })
})

describe("the decision for the own-app reads", () => {
  const facts: OwnerAppFacts = { appId: APP, pageTools: [], uiTools: ["app_status", "workflow_status", "agent_output", "app_session_events", "session_artifact_list", "workflow_artifact_get", "app_session_tree"], cards: new Map(), exposes: new Map(), remoteOpen: [], remoteClose: [], cardsReadable: true }
  it("opens them with only the arguments each takes; `full` stays for app_status and workflow_status", () => {
    expect(decideOwnerTool(facts, "workflow_status", { runId: "r", full: true })).toMatchObject({ open: true, runner: "host", args: { runId: "r", full: true } })
    expect(decideOwnerTool(facts, "app_status", { appRunId: "r", full: true })).toMatchObject({ open: true })
    expect(decideOwnerTool(facts, "workflow_artifact_get", { runId: "r", key: "k", full: true })).toMatchObject({ open: true, args: { runId: "r", key: "k" } })
    expect(decideOwnerTool(facts, "agent_output", { sessionId: "s", id: "other" })).toEqual({ open: false, reason: "host_read_args" })
    expect(decideOwnerTool(facts, "app_session_events", { idOrName: "x" })).toEqual({ open: false, reason: "host_read_args" })
  })
  it("leaves app_session_tree closed: it takes no id and lists every session", () => {
    expect(decideOwnerTool(facts, "app_session_tree", {})).toEqual({ open: false, reason: "host_tool_not_open" })
  })
})
