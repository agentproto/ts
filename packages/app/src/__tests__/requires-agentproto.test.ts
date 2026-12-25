import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { defineAgent } from "@agentproto/agent"
import { defineApp } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"
import { normalizeManifestFields } from "../manifest-fields.js"
import { versionAtLeast } from "../version-range.js"

const agent = { agent: defineAgent({ schema: "agent/v1", id: "clerk", description: "Files things.", model: "claude-sonnet-5" }), body: "File things." }
const parse = (requires: unknown) => normalizeManifestFields({ requires }, { agents: [], workflows: [] }, m => new Error(m))

describe("requires.agentproto", () => {
  it("is kept as written, and absent when not declared", () => {
    expect(parse({ agentproto: "2.1.0" }).requirements.agentproto).toBe("2.1.0")
    expect("agentproto" in parse({ browser: true }).requirements).toBe(false)
  })

  it.each(["^2.1", "2.1", ">=2.1.0", "2.1.0-rc1", "v2.1.0", "", 2.1, null])("refuses %j", value => {
    expect(() => parse({ agentproto: value })).toThrow(/requires\.agentproto/)
  })

  it("survives emit and load, alone or beside other needs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "requires-agentproto-"))
    try {
      for (const requires of [{ agentproto: "2.1.0" }, { agentproto: "2.1.0", browser: true, apps: ["@acme/notes"] }]) {
        await defineApp({ id: "@acme/clerk", name: "Clerk", agents: [agent], requires }).emit(dir)
        const loaded = await loadAppHandle(dir)
        expect(loaded.requirements).toMatchObject({ ...requires, browser: "browser" in requires })
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("compares numbers, not text", () => {
    expect(versionAtLeast("2.10.0", "2.9.0")).toBe(true)
    expect(versionAtLeast("2.0.9", "2.1.0")).toBe(false)
  })
})
