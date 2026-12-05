/**
 * Direct tests for the `agentproto doctor` hook-PATH check
 * (`commands/doctor-hook-path.ts`). The binary lookup is injected; the
 * settings file is a temp file. Expected values are read off the code.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, it, expect } from "vitest"
import {
  HOOK_STEP_ID,
  checkHookPath,
  proposeHookPathFix,
  type HookBinLookup,
} from "../commands/doctor-hook-path.js"

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hook-path-"))
  file = join(dir, "settings.json")
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function writeSettings(commands: string[]): void {
  writeFileSync(
    file,
    JSON.stringify({
      hooks: {
        Stop: [{ hooks: commands.map(command => ({ type: "command", command })) }],
        SessionStart: [{ hooks: [{ type: "command", command: commands[0] ?? "true" }] }],
      },
    }),
  )
}

const lookupFrom =
  (login: string | null, current: string | null): HookBinLookup =>
  async (_name, via) =>
    via === "login-shell" ? login : current

describe("checkHookPath", () => {
  it("no settings file, or no bare agentproto hook command → no report", async () => {
    expect(await checkHookPath(join(dir, "missing.json"), lookupFrom(null, null))).toEqual({ report: null })
    writeSettings(["/opt/bin/agentproto hook inbox", "echo hi"])
    expect(await checkHookPath(file, lookupFrom(null, null))).toEqual({ report: null })
    writeFileSync(file, "not json")
    expect(await checkHookPath(file, lookupFrom(null, null))).toEqual({ report: null })
  })

  it("ok when the login shell resolves agentproto", async () => {
    writeSettings(["agentproto hook inbox"])
    const r = await checkHookPath(file, lookupFrom("/usr/local/bin/agentproto", null))
    expect(r.proposal).toBeUndefined()
    expect(r.report?.id).toBe(HOOK_STEP_ID)
    expect(r.report?.required).toBe(false)
    const check = r.report!.checks[0]!
    expect(check.id).toBe("hooks.path")
    expect(check.status).toBe("ok")
    expect(check.detail).toBe("/usr/local/bin/agentproto")
  })

  it("warns with an export line and a proposal when only the current PATH has it", async () => {
    writeSettings(["agentproto hook inbox", "agentproto hook stop --quiet"])
    const r = await checkHookPath(file, lookupFrom(null, "/home/u/.npm/bin/agentproto"))
    const check = r.report!.checks[0]!
    expect(check.status).toBe("warn")
    expect(check.fix).toContain('export PATH="/home/u/.npm/bin:$PATH"')
    expect(check.fix).toContain("agentproto doctor --fix")
    expect(check.data).toMatchObject({
      file,
      commands: ["agentproto hook inbox", "agentproto hook stop --quiet"],
      absolute: "/home/u/.npm/bin/agentproto",
    })
    expect(r.proposal).toEqual({
      file,
      absolute: "/home/u/.npm/bin/agentproto",
      diff:
        '- "command": "agentproto hook inbox"\n' +
        '+ "command": "/home/u/.npm/bin/agentproto hook inbox"\n' +
        '- "command": "agentproto hook stop --quiet"\n' +
        '+ "command": "/home/u/.npm/bin/agentproto hook stop --quiet"',
    })
  })

  it("warns without a proposal when agentproto is found nowhere", async () => {
    writeSettings(["agentproto hook inbox"])
    const r = await checkHookPath(file, lookupFrom(null, null))
    const check = r.report!.checks[0]!
    expect(check.status).toBe("warn")
    expect(check.fix).toContain('export PATH="<dir containing agentproto>:$PATH"')
    expect(check.fix).not.toContain("--fix")
    expect(r.proposal).toBeUndefined()
  })
})

describe("proposeHookPathFix", () => {
  it("quotes an absolute path with spaces", () => {
    writeSettings(["agentproto hook inbox"])
    expect(proposeHookPathFix(file, "/Users/a b/bin/agentproto")).toBe(
      '- "command": "agentproto hook inbox"\n' + "+ \"command\": \"'/Users/a b/bin/agentproto' hook inbox\"",
    )
  })

  it("null without settings or bare hook commands", () => {
    expect(proposeHookPathFix(join(dir, "missing.json"), "/x/agentproto")).toBeNull()
    writeSettings(["echo nothing"])
    expect(proposeHookPathFix(file, "/x/agentproto")).toBeNull()
  })
})
