import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { expect, it } from "vitest"
import { winLegacyStartupScriptPath, winStartupScriptPath } from "../commands/daemon.js"
import { createFakeContext, createFakeFs } from "./__fixtures__/fake-context.js"
import { daemonStep } from "./steps/daemon.js"

it.each([
  { format: "hidden", launcher: winStartupScriptPath, status: "ok" },
  { format: "legacy", launcher: winLegacyStartupScriptPath, status: "warn" },
])("recognizes the $format Startup launcher and offers to start an installed daemon", async ({ launcher, status }) => {
  const appData = await mkdtemp(join(tmpdir(), "agentproto-startup-"))
  try {
    const startup = launcher(undefined, appData)
    await mkdir(dirname(startup), { recursive: true })
    await writeFile(startup, "@echo off")
    const checks = await daemonStep.detect(createFakeContext({
      platform: "win32",
      env: { APPDATA: appData },
      fs: { ...createFakeFs(), access },
      health: null,
      exec: () => ({ code: 1, stdout: "", stderr: "" }),
    }))

    expect(checks.find(check => check.id === "daemon.service")).toMatchObject({
      title: "Startup launcher",
      status,
      data: { installed: true },
    })
    expect(checks.find(check => check.id === "daemon.health")?.fix).toBe("agentproto daemon start")
  } finally {
    await rm(appData, { recursive: true, force: true })
  }
})
