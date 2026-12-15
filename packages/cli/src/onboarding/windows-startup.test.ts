import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { expect, it } from "vitest"
import { winStartupScriptPath } from "../commands/daemon.js"
import { createFakeContext, createFakeFs } from "./__fixtures__/fake-context.js"
import { daemonStep } from "./steps/daemon.js"

it("recognizes the Startup launcher and offers to start an installed daemon", async () => {
  const appData = await mkdtemp(join(tmpdir(), "agentproto-startup-"))
  try {
    const startup = winStartupScriptPath(undefined, appData)
    await mkdir(dirname(startup), { recursive: true })
    await writeFile(startup, "@echo off")
    const checks = await daemonStep.detect(createFakeContext({
      platform: "win32",
      env: { APPDATA: appData },
      fs: { ...createFakeFs(), readFile: path => readFile(path, "utf8") },
      health: null,
      exec: () => ({ code: 1, stdout: "", stderr: "" }),
    }))

    expect(checks.find(check => check.id === "daemon.service")).toMatchObject({
      title: "Startup launcher",
      status: "ok",
      data: { installed: true },
    })
    expect(checks.find(check => check.id === "daemon.health")?.fix).toBe("agentproto daemon start")
  } finally {
    await rm(appData, { recursive: true, force: true })
  }
})
