/**
 * The `tools.inheritDeny` setting is read only when a launcher carries refusals it inherited: with none, the call never reads the config file.
 * The setting is written `on` in a made-up home; reading it shows as `inheritDenyModeNow()` leaving `report`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { inheritDenyModeNow, resetInheritDenyMode } from "../inherit-deny.js"
import { launcherRefusal } from "../launcher-gate.js"
import { readInheritDenyModeFor } from "../../sessions/launcher-grants.js"

const DENY = { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/zzcible" }] }
const launcher = (extra: Record<string, unknown> = {}) => ({ sessionId: "sess_l", proved: false, ...extra }) as never
const sessions = { get: () => undefined }

describe("the inheritDeny setting is read only for a launcher that inherited something", () => {
  let tmp: string
  let oldHome: string | undefined
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "inherit-read-"))
    oldHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = tmp
    mkdirSync(tmp, { recursive: true })
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ tools: { inheritDeny: "on" } }))
    resetInheritDenyMode()
  })
  afterEach(() => {
    if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = oldHome
    resetInheritDenyMode()
    rmSync(tmp, { recursive: true, force: true })
  })

  it("witness: the file is read from this home, and says on", async () => {
    await readInheritDenyModeFor([launcher({ inheritedDenyGrants: [DENY] })])
    expect(inheritDenyModeNow()).toBe("on")
  })
  it("no launcher, a launcher with nothing inherited (own refusals only): the file is not read", async () => {
    await readInheritDenyModeFor(undefined)
    await readInheritDenyModeFor([launcher(), launcher({ denyGrants: [DENY] })], sessions)
    expect(inheritDenyModeNow()).toBe("report")
  })
  it("a step's launcherRefusal with nothing inherited does not read it; with something inherited it does", async () => {
    await launcherRefusal({ tool: "zzcible", args: {}, launchers: [launcher()], sessions })
    expect(inheritDenyModeNow()).toBe("report")
    await launcherRefusal({ tool: "zzcible", args: {}, launchers: [launcher({ inheritedDenyGrants: [DENY] })], sessions })
    expect(inheritDenyModeNow()).toBe("on")
  })
})
