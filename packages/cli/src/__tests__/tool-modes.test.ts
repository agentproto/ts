/**
 * Tests for `agentproto tool-modes <list|set|unset>` — driven through the
 * public `runToolModes` entrypoint against a throwaway HOME, so the display
 * and the write path exercise a real config round-trip without touching the
 * real ~/.agentproto/config.json.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Mock node:os so homedir() (used by CONFIG_FILE_PATH) is our temp dir.
const { FAKE_HOME } = vi.hoisted(() => ({ FAKE_HOME: { value: "" } }))

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>()
  return { ...actual, homedir: () => FAKE_HOME.value }
})

import { runToolModes } from "../commands/tool-modes.js"

function configPath(): string {
  return join(FAKE_HOME.value, ".agentproto", "config.json")
}
function writeConfig(modes: unknown): void {
  mkdirSync(join(FAKE_HOME.value, ".agentproto"), { recursive: true })
  writeFileSync(configPath(), JSON.stringify({ tools: { modes } }))
}
function onDiskModes(): unknown {
  return (JSON.parse(readFileSync(configPath(), "utf8")) as { tools?: { modes?: unknown } }).tools?.modes
}

let out: string[]
let err: string[]
let outSpy: { mockRestore: () => void }
let errSpy: { mockRestore: () => void }

beforeEach(() => {
  FAKE_HOME.value = mkdtempSync(join(tmpdir(), "agp-tool-modes-cmd-"))
  out = []
  err = []
  outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk))
    return true
  })
  errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    err.push(String(chunk))
    return true
  })
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
  rmSync(FAKE_HOME.value, { recursive: true, force: true })
})

describe("agentproto tool-modes list", () => {
  it("prints approve with its approver and never a raw object", async () => {
    writeConfig({
      "app:example-books/post-entry": { mode: "approve", approver: "agent" },
      "action:example-books:create": { mode: "bypass" },
      "app:example-books/garbage": { mode: { not: "a mode" } },
    })
    const code = await runToolModes(["list"])
    expect(code).toBe(0)
    const printed = out.join("")
    expect(printed).toContain("app:example-books/post-entry approve (approver: agent)")
    expect(printed).toContain("action:example-books:create bypass")
    // A malformed line is dropped by the shared validation, never printed raw.
    expect(printed).not.toContain("garbage")
    expect(printed).not.toContain("[object Object]")
  })

  it("a stored human pin reads as its approve alias with approver human", async () => {
    writeConfig({ "app:example-books/post-entry": { mode: "human" } })
    const code = await runToolModes(["list"])
    expect(code).toBe(0)
    expect(out.join("")).toContain("app:example-books/post-entry approve (approver: human)")
  })
})

describe("agentproto tool-modes set", () => {
  it("stores the deprecated human spelling as approve", async () => {
    const code = await runToolModes(["set", "app:example-books/post-entry", "human"])
    expect(code).toBe(0)
    expect(onDiskModes()).toEqual({ "app:example-books/post-entry": { mode: "approve" } })
    expect(out.join("")).toContain("app:example-books/post-entry approve")
  })

  it("--approver is stored on an approve pin and echoed back", async () => {
    const code = await runToolModes(["set", "app:example-books/post-entry", "approve", "--approver", "agent"])
    expect(code).toBe(0)
    expect(onDiskModes()).toEqual({ "app:example-books/post-entry": { mode: "approve", approver: "agent" } })
    expect(out.join("")).toContain("app:example-books/post-entry approve (approver: agent)")
  })

  it("refuses an approver on a mode other than approve, and an unknown approver, without writing", async () => {
    expect(await runToolModes(["set", "app:example-books/post-entry", "bypass", "--approver", "agent"])).toBe(2)
    expect(err.join("")).toContain("only rides on")
    expect(await runToolModes(["set", "app:example-books/post-entry", "approve", "--approver", "everyone"])).toBe(2)
    expect(err.join("")).toContain("is not an approver")
    expect(existsSync(configPath())).toBe(false)
  })
})
