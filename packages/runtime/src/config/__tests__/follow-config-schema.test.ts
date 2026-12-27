import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { followSilentTurnsFromConfigFile } from "../follow-config-schema.js"

describe("followSilentTurnsFromConfigFile", () => {
  let dir: string
  let previous: string | undefined
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "follow-config-"))
    previous = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = dir
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  })

  const writeConfig = (value: unknown): void => {
    const tmp = join(dir, "config.json.tmp")
    writeFileSync(tmp, JSON.stringify(value))
    renameSync(tmp, join(dir, "config.json"))
  }

  it("reads follow.silentTurns and reloads after a rewrite; absent or malformed values are safely empty", () => {
    writeConfig({ follow: { silentTurns: { texts: ["RIEN"], tools: ["skip_turn"] } } })
    expect(followSilentTurnsFromConfigFile()).toEqual({ texts: ["RIEN"], tools: ["skip_turn"] })

    writeConfig({ follow: { silentTurns: { texts: ["OK"] } } })
    expect(followSilentTurnsFromConfigFile()).toEqual({ texts: ["OK"] })

    writeConfig({ follow: { silentTurns: { texts: "oops", tools: [1, "skip_turn"] } } })
    expect(followSilentTurnsFromConfigFile()).toEqual({ tools: ["skip_turn"] })

    writeConfig({})
    expect(followSilentTurnsFromConfigFile()).toBeUndefined()
  })
})
