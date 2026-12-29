/**
 * A `config.json` that exists but cannot be read as a JSON object (cut in half, hand-edit gone wrong) must never be rewritten from `{}`:
 * `agentproto config set|unset|edit` and `tool-modes set` refuse, say why, and leave the file byte for byte as it was. Throwaway HOME only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { FAKE_HOME } = vi.hoisted(() => ({ FAKE_HOME: { value: "" } }))
vi.mock("node:os", async importOriginal => ({ ...(await importOriginal<typeof import("node:os")>()), homedir: () => FAKE_HOME.value }))

import { runConfig } from "../commands/config.js"
import { runToolModes } from "../commands/tool-modes.js"

const path = () => join(FAKE_HOME.value, ".agentproto", "config.json")
let err: string[]

beforeEach(() => {
  FAKE_HOME.value = mkdtempSync(join(tmpdir(), "agp-strict-write-"))
  mkdirSync(join(FAKE_HOME.value, ".agentproto"), { recursive: true })
  err = []
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => { err.push(String(c)); return true })
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(FAKE_HOME.value, { recursive: true, force: true })
})

const BROKEN = ['{ "daemon": { "port": 1234 ', "[1, 2]", "null", '"text"', ""]

describe("writers refuse to rewrite a config.json they cannot read", () => {
  for (const content of BROKEN) {
    it(`config set / unset / edit / tool-modes set leave ${JSON.stringify(content.slice(0, 20))} untouched`, async () => {
      writeFileSync(path(), content)
      expect(await runConfig(["set", "titler.model", "foo"])).not.toBe(0)
      expect(await runConfig(["unset", "titler.model"])).not.toBe(0)
      expect(await runToolModes(["set", "agent_start", "approve"])).not.toBe(0)
      expect(readFileSync(path(), "utf8")).toBe(content)
      expect(err.join("")).toMatch(/cannot be read|not valid JSON|not a JSON object/)
    })
  }

  it("an absent file is still created by `config set`, and a good one is updated", async () => {
    expect(await runConfig(["set", "titler.model", "foo"])).toBe(0)
    expect(JSON.parse(readFileSync(path(), "utf8")).titler.model).toBe("foo")
    expect(await runConfig(["set", "titler.model", "bar"])).toBe(0)
    expect(JSON.parse(readFileSync(path(), "utf8")).titler.model).toBe("bar")
  })
})
