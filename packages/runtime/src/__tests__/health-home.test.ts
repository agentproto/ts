/**
 * `/health` tells callers which agentproto home the daemon serves, so a CLI
 * running under another home can refuse to write into the wrong registry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildHealthBody, buildMinimalHealthBody } from "../http/routes/health.js"

let sandbox: string
let home: string

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "agp-health-home-"))
  home = join(sandbox, "home")
  vi.stubEnv("AGENTPROTO_HOME", home)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(sandbox, { recursive: true, force: true })
})

describe("health home identity", () => {
  it("reports the daemon's agentproto home", () => {
    const body = buildHealthBody({ workspace: join(sandbox, "ws"), registered: [] }, { startedAt: Date.now(), instanceId: "i-1" })
    expect(body.home).toBe(home)
  })

  it("reports the default home when AGENTPROTO_HOME is unset", () => {
    delete process.env.AGENTPROTO_HOME
    const body = buildHealthBody({ workspace: join(sandbox, "ws"), registered: [] }, { startedAt: Date.now(), instanceId: "i-1" })
    expect(typeof body.home).toBe("string")
    expect(body.home).toMatch(/\.agentproto$/)
  })

  it("does not put the home (or any path) in the minimal body an anonymous remote request gets", () => {
    const body = buildMinimalHealthBody({ workspace: join(sandbox, "ws"), registered: [] }, { startedAt: Date.now(), instanceId: "i-1" })
    expect(body).not.toHaveProperty("home")
    expect(JSON.stringify(body)).not.toContain(sandbox)
  })
})
