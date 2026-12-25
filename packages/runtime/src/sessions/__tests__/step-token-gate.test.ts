import { describe, expect, it } from "vitest"

import { stepBelongsToApp, type StepOwnership } from "../step-token-gate.js"

const appSessions = new Set(["sess_app"])
const isApp = (id: string) => appSessions.has(id)

describe("stepBelongsToApp", () => {
  it.each<[string, StepOwnership, boolean]>([
    ["nothing is known of an app", {}, false],
    ["a run of no app, started by an ordinary session", { launchers: [{ sessionId: "sess_plain" }], parentSessionId: "sess_other" }, false],
    ["a boundary", { boundary: {} }, true],
    ["a data directory", { appDataDir: "/data" }, true],
    ["a run attributed to an app", { runAppId: "@acme/app" }, true],
    ["a run called by an app", { callerAppId: "@acme/app" }, true],
    ["a run with no app that an installed app may own", { appUnclear: true }, true],
    ["a step run under the workflow of an app", { currentRunApp: "@acme/app" }, true],
    ["a launcher recorded as the session of an app", { launchers: [{ sessionId: "sess_plain", appBoundary: "{}" }] }, true],
    ["a launcher that is the session of an app now", { launchers: [{ sessionId: "sess_plain" }, { sessionId: "sess_app" }] }, true],
    ["a parent that is the session of an app", { parentSessionId: "sess_app" }, true],
    ["a parent that is an ordinary session", { parentSessionId: "sess_plain" }, false],
    ["several facts at once", { boundary: {}, runAppId: "@acme/app", parentSessionId: "sess_app" }, true],
  ])("%s", (_name, own, expected) => {
    expect(stepBelongsToApp(own, isApp)).toBe(expected)
  })
})
