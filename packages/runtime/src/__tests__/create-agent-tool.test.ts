/**
 * Unit tests for `create_agent` (`create-agent-tool.ts`): the pure manifest
 * writer shared by the MCP tool. Exercises validation errors, the
 * write-only-when-absent guard, `force`, and the canonical layout.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { existsSync } from "node:fs"
import { join } from "node:path"
import matter from "gray-matter"
import { createAgentManifest } from "../create-agent-tool.js"
import { loadAgentManifestDefaults } from "../spawn/agent-manifest.js"

/** An installation with no Claude anywhere: its default is another provider's model. */
const INSTALL_MODEL = "openai/gpt-5.5"

const tmpRoots: string[] = []
async function mktmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "runtime-create-agent-"))
  tmpRoots.push(dir)
  return dir
}
/** The installation's settings live under `$AGENTPROTO_HOME` (a temp one per test). */
let home: string
beforeEach(async () => {
  home = await mktmp()
  process.env.AGENTPROTO_HOME = home
  await setInstall({ models: { "agent.default": INSTALL_MODEL } })
})
const setInstall = (config: unknown) => writeFile(join(home, "config.json"), JSON.stringify(config), "utf8")
const setPresets = (presets: Array<{ harnessSlug: string; defaultModel?: string; isDefault: boolean }>) =>
  writeFile(
    join(home, "harness-presets.json"),
    JSON.stringify({ version: 1, presets: presets.map((p, i) => ({ id: `p${i}`, name: `P${i}`, ...p })) }),
    "utf8",
  )

afterEach(async () => {
  delete process.env.AGENTPROTO_HOME
  for (const p of tmpRoots) await rm(p, { recursive: true, force: true })
  tmpRoots.length = 0
})

describe("createAgentManifest", () => {
  it("writes a valid agent/v1 manifest under the canonical layout", async () => {
    const workspace = await mktmp()
    const created = await createAgentManifest({ workspace, id: "reviewer" })
    expect(created.id).toBe("reviewer")
    expect(created.path).toBe(join(workspace, ".agents", "reviewer", "AGENT.md"))
    const fm = matter(await readFile(created.path, "utf8")).data as Record<string, unknown>
    expect(fm.schema).toBe("agent/v1")
    expect(fm.id).toBe("reviewer")
    expect(fm.model).toBe(INSTALL_MODEL)
  })

  it("writes no `tools` key: a key is a declaration, and `tools: []` would give the agent no daemon tool", async () => {
    const workspace = await mktmp()
    const created = await createAgentManifest({ workspace, id: "reviewer" })
    const fm = matter(await readFile(created.path, "utf8")).data as Record<string, unknown>
    expect(Object.hasOwn(fm, "tools")).toBe(false)
    expect(fm.skills).toEqual([])
  })

  it("strips an @owner/ prefix for the on-disk dir (matches spawn resolution)", async () => {
    const workspace = await mktmp()
    const created = await createAgentManifest({ workspace, id: "@acme/reviewer" })
    expect(created.id).toBe("reviewer")
    expect(created.path).toBe(join(workspace, ".agents", "reviewer", "AGENT.md"))
    const fm = matter(await readFile(created.path, "utf8")).data as Record<string, unknown>
    expect(fm.id).toBe("@acme/reviewer")
  })

  it("throws on an existing manifest without force", async () => {
    const workspace = await mktmp()
    await createAgentManifest({ workspace, id: "dup" })
    await expect(createAgentManifest({ workspace, id: "dup" })).rejects.toThrow(/already exists/)
  })

  it("overwrites with force", async () => {
    const workspace = await mktmp()
    await createAgentManifest({ workspace, id: "dup" })
    const created = await createAgentManifest({
      workspace,
      id: "dup",
      force: true,
      description: "Second.",
    })
    const fm = matter(await readFile(created.path, "utf8")).data as Record<string, unknown>
    expect(fm.description).toBe("Second.")
  })

  it("surfaces a validation error for an invalid slug", async () => {
    const workspace = await mktmp()
    await expect(createAgentManifest({ workspace, id: "Not A Slug" })).rejects.toThrow(/defineAgent/i)
  })

  it("refuses a directory that is a manifest dir with no AGENT.md conflict", async () => {
    // A dir without an AGENT.md is not an existing manifest — the write succeeds.
    const workspace = await mktmp()
    await mkdir(join(workspace, ".agents", "fresh"), { recursive: true })
    await writeFile(join(workspace, ".agents", "fresh", "other.txt"), "x", "utf8")
    const created = await createAgentManifest({ workspace, id: "fresh" })
    expect(created.path).toBe(join(workspace, ".agents", "fresh", "AGENT.md"))
  })
})

describe("createAgentManifest default model (the installation's)", () => {
  const modelOf = async (path: string) => (matter(await readFile(path, "utf8")).data as { model?: string }).model
  const create = async (extra: { model?: string } = {}) =>
    createAgentManifest({ workspace: await mktmp(), id: "made", ...extra })

  it("asks for `model` when the installation sets none, and writes nothing", async () => {
    await setInstall({})
    const workspace = await mktmp()
    await expect(createAgentManifest({ workspace, id: "made" })).rejects.toThrow(
      /Pass `model`.*config set models\.agent\.default/s,
    )
    expect(existsSync(join(workspace, ".agents", "made", "AGENT.md"))).toBe(false)
  })

  it("takes an explicit model over any setting", async () => {
    expect(await modelOf((await create({ model: "x/y" })).path)).toBe("x/y")
  })

  it("lets the workspace's agentproto.json win over the daemon config", async () => {
    const workspace = await mktmp()
    await writeFile(join(workspace, "agentproto.json"), JSON.stringify({ models: { "agent.default": "w/model" } }), "utf8")
    expect(await modelOf((await createAgentManifest({ workspace, id: "made" })).path)).toBe("w/model")
  })

  it("falls back to the model of the default harness presets when they agree", async () => {
    await setInstall({})
    await setPresets([
      { harnessSlug: "opencode", defaultModel: "opencode/kimi", isDefault: true },
      { harnessSlug: "codex", defaultModel: "ignored", isDefault: false },
      { harnessSlug: "hermes", isDefault: true },
    ])
    expect(await modelOf((await create()).path)).toBe("opencode/kimi")
  })

  it("asks which one when the default presets name different models", async () => {
    await setInstall({})
    await setPresets([
      { harnessSlug: "opencode", defaultModel: "opencode/kimi", isDefault: true },
      { harnessSlug: "codex", defaultModel: "gpt-5.5", isDefault: true },
    ])
    await expect(create()).rejects.toThrow(/opencode\/kimi.*gpt-5\.5/s)
  })

  it("gives a spawn on a non-Claude harness the installation's model, with no Claude id", async () => {
    const created = await create()
    const manifest = await loadAgentManifestDefaults(created.path, { adapter: "opencode" })
    expect(manifest.ok && manifest.defaults.model).toBe(INSTALL_MODEL)
    expect(created.contents).not.toContain("claude")
  })
})

describe("createAgentManifest grants (actions.granted)", () => {
  async function writeCaller(workspace: string, id: string, granted: string[]): Promise<void> {
    await mkdir(join(workspace, ".agents", id), { recursive: true })
    const actions = granted.length > 0 ? `actions:\n  granted:\n${granted.map(g => `    - ${g}`).join("\n")}\n` : ""
    await writeFile(
      join(workspace, ".agents", id, "AGENT.md"),
      `---\nschema: agent/v1\nid: ${id}\ndescription: caller\nmodel: claude-sonnet-5\n${actions}---\n`,
      "utf8",
    )
  }

  it("grants nothing by default", async () => {
    const workspace = await mktmp()
    const created = await createAgentManifest({ workspace, id: "plain" })
    const fm = matter(await readFile(created.path, "utf8")).data as Record<string, unknown>
    expect(fm.actions).toBeUndefined()
  })

  it("writes actions.granted: [create_tool] when asked, by a caller that holds that grant", async () => {
    const workspace = await mktmp()
    await writeCaller(workspace, "builder", ["create_tool"])
    const created = await createAgentManifest({
      workspace,
      id: "toolsmith",
      grants: ["create_tool"],
      callerAgentId: "builder",
    })
    const fm = matter(await readFile(created.path, "utf8")).data as { actions?: { granted?: unknown[] } }
    expect(fm.actions?.granted).toEqual(["create_tool"])
  })

  it("refuses to hand out a grant the caller does not hold (no escalation)", async () => {
    const workspace = await mktmp()
    await writeCaller(workspace, "mallory", [])
    await expect(
      createAgentManifest({ workspace, id: "toolsmith", grants: ["create_tool"], callerAgentId: "mallory" }),
    ).rejects.toThrow(/does not grant 'create_tool'/)
    expect(existsSync(join(workspace, ".agents", "toolsmith", "AGENT.md"))).toBe(false)
  })

  it("refuses a grant when the call carries no caller identity", async () => {
    const workspace = await mktmp()
    await expect(
      createAgentManifest({ workspace, id: "toolsmith", grants: ["create_tool"] }),
    ).rejects.toThrow(/no authenticated caller identity/)
  })
})

describe("registerCreateAgentTool notification", () => {
  it("notifies the card watcher of its workspace after writing a card", async () => {
    const { registerCreateAgentTool } = await import("../create-agent-tool.js")
    const { onAgentCreated } = await import("../routines/card-watch.js")
    const workspace = await mktmp()
    let handler: ((input: Record<string, unknown>) => Promise<{ isError?: boolean }>) | undefined
    const server = { tool: (_n: string, _d: string, _s: unknown, h: typeof handler) => void (handler = h) }
    registerCreateAgentTool(server as never, { workspace })
    let calls = 0
    const off = onAgentCreated(workspace, () => void calls++)
    const result = await handler!({ id: "watched" })
    expect(result.isError).toBeUndefined()
    expect(calls).toBe(1)
    await handler!({ id: "watched" }) // already exists: tool error, no notification
    expect(calls).toBe(1)
    off()
  })
})
