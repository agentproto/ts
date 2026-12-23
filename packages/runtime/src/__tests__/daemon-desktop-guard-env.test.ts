/**
 * A daemon started by hand from a Claude Desktop Bash inherits the env the
 * `agentproto hook command-guard` hook exports there. That env describes the
 * desktop session, not the daemon: a real `createGateway` boot must drop it, so
 * what the daemon launches later (here a `ui.build`) does not carry it.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ensureAppUiBuilt } from "../apps/ui-build.js"
import { createGateway, type GatewayHandle } from "../index.js"

const NAMES = [
  "AGENTPROTO_COMMAND_GUARD_CALLER",
  "AGENTPROTO_COMMAND_GUARD_TOP_WAIT",
  "AGENTPROTO_GH_PROVENANCE",
  "AGENTPROTO_COMMAND_GUARD",
] as const

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      srv.close(() => resolve(typeof addr === "object" && addr ? addr.port : 0))
    })
  })
}

let root: string
let gateway: GatewayHandle | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-desktop-guard-"))
  vi.stubEnv("HOME", root)
  vi.stubEnv("AGENTPROTO_HOME", join(root, ".agentproto"))
  for (const name of NAMES) vi.stubEnv(name, undefined)
})

afterEach(async () => {
  await gateway?.stop()
  gateway = undefined
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

/** Boot a daemon under `env`, then report what a `ui.build` it runs sees. */
async function envSeenByUiBuild(env: Partial<Record<(typeof NAMES)[number], string>>): Promise<string[]> {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  gateway = await createGateway({
    workspace: root,
    specs: [],
    port: await freePort(),
    boot: false,
    persist: false,
    persistPath: join(root, "sessions.json"),
  })
  const uiPath = join(root, "index.html")
  const print = NAMES.map(name => `echo "\${${name}-unset}"`).join("; ")
  const result = await ensureAppUiBuilt({
    dir: root,
    uiPath,
    build: { command: `{ ${print}; } > "${uiPath}"` },
    guardShimDir: join(root, "no-shims"),
  })
  expect(result.ok).toBe(true)
  return (await readFile(uiPath, "utf8")).trim().split("\n")
}

describe.skipIf(process.platform === "win32")("daemon started from a desktop shell", () => {
  it("drops the desktop signature and its observe mode", async () => {
    const seen = await envSeenByUiBuild({
      AGENTPROTO_COMMAND_GUARD_CALLER: "desktop",
      AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "90",
      AGENTPROTO_GH_PROVENANCE: "0",
      AGENTPROTO_COMMAND_GUARD: "observe",
    })
    expect(seen).toEqual(["unset", "unset", "unset", "unset"])
  }, 60_000)

  it("keeps a mode other than observe under the desktop signature", async () => {
    const seen = await envSeenByUiBuild({ AGENTPROTO_COMMAND_GUARD_CALLER: "desktop", AGENTPROTO_COMMAND_GUARD: "off" })
    expect(seen).toEqual(["unset", "unset", "unset", "off"])
  }, 60_000)

  it("touches nothing without the desktop signature", async () => {
    const env = { AGENTPROTO_COMMAND_GUARD: "off", AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "45", AGENTPROTO_GH_PROVENANCE: "0" }
    expect(await envSeenByUiBuild(env)).toEqual(["unset", "45", "0", "off"])
  }, 60_000)
})
