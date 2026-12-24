/** The settings.set tool: validated field-by-field patch on settings.json. Runs the real script. */
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const SCRIPT = join(APP_DIR, "scripts", "settings-set.mjs")
const START = { caps: { default: 100, overrides: { promotions: 20 } }, stale_after_min: 90, connection: null, mailbox: null, connections_url: "" }

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mail-triage-settings-"))
  writeFileSync(join(dir, "settings.json"), JSON.stringify(START))
  writeFileSync(join(dir, "rules.json"), '{"families":[]}')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(patch: unknown): { ok: boolean; out: string } {
  try {
    const out = execFileSync("node", [SCRIPT, JSON.stringify(patch)], { env: { ...process.env, AGENTPROTO_APP_DATA_DIR: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    return { ok: true, out }
  } catch (err) {
    return { ok: false, out: String((err as { stderr?: unknown }).stderr) }
  }
}
const saved = () => JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))

describe("mailtriage.settings.set", () => {
  it("writes a valid patch and keeps the other fields", () => {
    const res = run({ connection: "conn-a", mailbox: "box-1", connections_url: "https://host.example.com/connections", caps: { default: 40 }, stale_after_min: 60 })
    expect(res.ok).toBe(true)
    expect(saved()).toEqual({
      caps: { default: 40, overrides: { promotions: 20 } },
      stale_after_min: 60,
      connection: "conn-a",
      mailbox: "box-1",
      connections_url: "https://host.example.com/connections",
    })
    expect(JSON.parse(res.out).settings.connection).toBe("conn-a")
  })

  it("leaves the untouched fields as they were", () => {
    expect(run({ mailbox: "box-2" }).ok).toBe(true)
    expect(saved()).toEqual({ ...START, mailbox: "box-2" })
  })

  it("accepts a path on the host and trims a stored choice", () => {
    expect(run({ connections_url: "/connections", connection: " conn-a " }).ok).toBe(true)
    expect(saved()).toMatchObject({ connections_url: "/connections", connection: "conn-a" })
  })

  it("refuses to overwrite a settings file that is not an object", () => {
    writeFileSync(join(dir, "settings.json"), "[]")
    const res = run({ mailbox: "box-2" })
    expect(res.ok).toBe(false)
    expect(res.out).toContain("not a JSON object")
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe("[]")
  })

  it("clears a choice with null and a link with an empty string", () => {
    run({ connection: "conn-a", connections_url: "https://host.example.com/c" })
    expect(run({ connection: null, connections_url: "" }).ok).toBe(true)
    expect(saved()).toMatchObject({ connection: null, connections_url: "" })
  })

  it("refuses an unknown key and writes nothing", () => {
    const res = run({ mailbox: "box-2", token: "secret" })
    expect(res.ok).toBe(false)
    expect(res.out).toContain('unknown setting "token"')
    expect(saved()).toEqual(START)
    expect(run({ caps: { overrides: {} } }).ok).toBe(false)
  })

  it("refuses a link that is not http(s)", () => {
    for (const url of ["javascript:alert(1)", "ftp://host.example.com", "//evil.example.com", "/\\evil", "https://a b"]) {
      expect(run({ connections_url: url }).ok).toBe(false)
    }
    expect(saved()).toEqual(START)
  })

  it("refuses out-of-range or non-integer numbers and an empty patch", () => {
    for (const patch of [{ caps: { default: 0 } }, { caps: { default: 1.5 } }, { caps: { default: 5000 } }, { stale_after_min: "90" }, {}]) {
      expect(run(patch).ok).toBe(false)
    }
    expect(saved()).toEqual(START)
  })

  it("touches no other file", () => {
    run({ mailbox: "box-2" })
    expect(readdirSync(dir).sort()).toEqual(["rules.json", "settings.json"])
    expect(readFileSync(join(dir, "rules.json"), "utf8")).toBe('{"families":[]}')
  })
})
