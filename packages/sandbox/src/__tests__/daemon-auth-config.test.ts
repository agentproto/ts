import { execFileSync, spawnSync } from "node:child_process"
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { daemonAuthConfigCommand } from "../daemon-bootstrap.js"

const TOKEN = "abcDEF123._~+/=-token"

describe.skipIf(process.platform === "win32")("daemonAuthConfigCommand", () => {
  let home = ""
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "daemon-auth-"))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  const run = (env: Record<string, string>) =>
    execFileSync("sh", ["-c", daemonAuthConfigCommand("DAEMON_TOKEN")], {
      env: { PATH: process.env.PATH, AGENTPROTO_HOME: home, ...env },
    })
  const read = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8"))

  it("writes the token to a 0600 config.json", () => {
    run({ DAEMON_TOKEN: TOKEN })
    expect(read()).toEqual({ daemon: { authToken: TOKEN } })
    expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600)
  })

  it("keeps the other settings and wins over the active profile's token", () => {
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        daemon: { label: "box", authToken: "old-token" },
        activeProfile: "p",
        profiles: { p: { daemon: { authToken: "profile-token", port: 1 } } },
      }),
    )
    run({ DAEMON_TOKEN: TOKEN })
    expect(read()).toEqual({
      daemon: { label: "box", authToken: TOKEN },
      activeProfile: "p",
      profiles: { p: { daemon: { port: 1 } } },
    })
  })

  it("replaces a config.json that does not parse", () => {
    writeFileSync(join(home, "config.json"), "{not json")
    run({ DAEMON_TOKEN: TOKEN })
    expect(read()).toEqual({ daemon: { authToken: TOKEN } })
  })

  it("swaps in a new 0600 file, never writing the token into the old one", () => {
    writeFileSync(join(home, "config.json"), "{}", { mode: 0o644 })
    linkSync(join(home, "config.json"), join(home, "previous.json"))
    run({ DAEMON_TOKEN: TOKEN })
    expect(readFileSync(join(home, "previous.json"), "utf8")).toBe("{}")
    expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600)
    expect(readdirSync(home).sort()).toEqual(["config.json", "previous.json"])
  })

  it("fails without a token, so the daemon is not started", () => {
    const result = spawnSync("sh", ["-c", daemonAuthConfigCommand("DAEMON_TOKEN")], {
      env: { PATH: process.env.PATH, AGENTPROTO_HOME: home },
    })
    expect(result.status).toBe(1)
  })
})
