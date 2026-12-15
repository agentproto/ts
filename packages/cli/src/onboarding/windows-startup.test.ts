import { expect, it } from "vitest"
import { winStartupScriptPath } from "../commands/daemon.js"
import { createFakeContext, createFakeFs, HOME } from "./__fixtures__/fake-context.js"
import { daemonStep } from "./steps/daemon.js"

it("recognizes the Startup launcher and offers to start an installed daemon", async () => {
  const appData = `${HOME}/AppData/Roaming`
  const startup = winStartupScriptPath(HOME, appData)
  const checks = await daemonStep.detect(createFakeContext({
    platform: "win32",
    env: { APPDATA: appData },
    fs: createFakeFs({ [startup]: "@echo off" }),
    health: null,
    exec: () => ({ code: 1, stdout: "", stderr: "" }),
  }))

  expect(checks.find(check => check.id === "daemon.service")).toMatchObject({
    title: "Startup launcher",
    status: "ok",
    data: { installed: true },
  })
  expect(checks.find(check => check.id === "daemon.health")?.fix).toBe("agentproto daemon start")
})
