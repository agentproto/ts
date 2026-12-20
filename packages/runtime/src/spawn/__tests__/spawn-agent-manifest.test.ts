/**
 * Unit tests for the spawn `agentId`/`agentPath` manifest resolution
 * (`spawn-agent-manifest.ts`): id→path, explicit path, missing manifest →
 * clear typed error, and unrelated/invalid input.
 */

import { describe, it, expect, afterEach } from "vitest"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveClerkHookConfig } from "@agentproto/clerk"
import { resolveAgentManifestPath, loadAgentManifestDefaults } from "../agent-manifest.js"

const tmpRoots: string[] = []
async function mktmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "runtime-spawn-manifest-"))
  tmpRoots.push(dir)
  return dir
}
afterEach(async () => {
  for (const p of tmpRoots) await rm(p, { recursive: true, force: true })
  tmpRoots.length = 0
})

/** Write a minimal valid AGENT.md at `<root>/.agents/<id>/AGENT.md`. */
async function writeAgent(root: string, id: string, body = `You are ${id}.`): Promise<string> {
  const dir = join(root, ".agents", id)
  await mkdir(dir, { recursive: true })
  const path = join(dir, "AGENT.md")
  await writeFile(
    path,
    [
      "---",
      "schema: agent/v1",
      `id: ${id}`,
      `description: Agent ${id}`,
      "model: test-model",
      "skills: [search]",
      "tools: [read_file]",
      "---",
      "",
      body,
    ].join("\n") + "\n",
    "utf8",
  )
  return path
}

describe("resolveAgentManifestPath", () => {
  it("resolves agentId to <root>/.agents/<id>/AGENT.md", () => {
    const out = resolveAgentManifestPath({ agentId: "reviewer" }, "/ws")
    expect(out).toEqual({ ok: true, path: join("/ws", ".agents", "reviewer", "AGENT.md") })
  })

  it("strips the @owner/ prefix for an owner-prefixed agentId (create→resolve round-trip)", () => {
    const out = resolveAgentManifestPath({ agentId: "@acme/reviewer" }, "/ws")
    expect(out).toEqual({ ok: true, path: join("/ws", ".agents", "reviewer", "AGENT.md") })
  })

  it("resolves an absolute agentPath as-is", () => {
    const out = resolveAgentManifestPath({ agentPath: "/tmp/x/AGENT.md" }, "/ws")
    expect(out).toEqual({ ok: true, path: "/tmp/x/AGENT.md" })
  })

  it("resolves a relative agentPath against the root", () => {
    const out = resolveAgentManifestPath({ agentPath: "agents/x/AGENT.md" }, "/ws")
    expect(out).toEqual({ ok: true, path: join("/ws", "agents/x/AGENT.md") })
  })

  it("prefers agentPath over agentId when both are set", () => {
    const out = resolveAgentManifestPath({ agentId: "a", agentPath: "./b/AGENT.md" }, "/ws")
    expect(out).toEqual({ ok: true, path: join("/ws", "./b/AGENT.md") })
  })

  it("resolves agentId to the app-emitted .agentproto/agents layout when .agents is absent", async () => {
    const root = await mktmp()
    const dir = join(root, ".agentproto", "agents", "reviewer")
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "AGENT.md"), "---\nschema: agent/v1\nid: reviewer\ndescription: r\n---\n", "utf8")
    const out = resolveAgentManifestPath({ agentId: "reviewer" }, root)
    expect(out).toEqual({ ok: true, path: join(dir, "AGENT.md") })
  })

  it("keeps the canonical .agents layout when both layouts exist", async () => {
    const root = await mktmp()
    await writeAgent(root, "reviewer")
    const emittedDir = join(root, ".agentproto", "agents", "reviewer")
    await mkdir(emittedDir, { recursive: true })
    await writeFile(join(emittedDir, "AGENT.md"), "---\nschema: agent/v1\nid: reviewer\ndescription: r\n---\n", "utf8")
    const out = resolveAgentManifestPath({ agentId: "reviewer" }, root)
    expect(out).toEqual({ ok: true, path: join(root, ".agents", "reviewer", "AGENT.md") })
  })

  it("errors clearly when agentId has no root", () => {
    const out = resolveAgentManifestPath({ agentId: "a" }, undefined)
    expect(out.ok).toBe(false)
    if (!out.ok) {
      expect(out.code).toBe("agent_manifest_unresolved")
      expect(out.message).toContain("cwd")
    }
  })

  it("returns no_agent_ref when neither field is given", () => {
    const out = resolveAgentManifestPath({}, "/ws")
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.code).toBe("no_agent_ref")
  })
})

describe("loadAgentManifestDefaults", () => {
  it("loads a manifest and projects model/instructions/skills/tools", async () => {
    const root = await mktmp()
    await writeAgent(root, "reviewer", "You review rigorously.")
    const out = await loadAgentManifestDefaults(join(root, ".agents", "reviewer", "AGENT.md"), {
      adapter: "opencode",
      resolveAgentAdapter: (async () => ({ deliversSessionSkills: true }) as never) as never,
    })
    expect(out.ok).toBe(true)
    if (out.ok) {
      // The manifest's own id is surfaced so the spawn can record the
      // caller's identity (binding the create_tool grant to the session).
      expect(out.defaults.id).toBe("reviewer")
      expect(out.defaults.model).toBe("test-model")
      expect(out.defaults.instructions).toContain("You review rigorously.")
      expect(out.defaults.skills).toEqual(["search"])
      expect(out.defaults.tools).toEqual(["read_file"])
    }
  })

  it("projects an `options` map (AGENT.md path) for a manifest-native adapter", async () => {
    const root = await mktmp()
    const path = await writeAgent(root, "native")
    const out = await loadAgentManifestDefaults(path, {
      adapter: "mastra-agent",
      resolveAgentAdapter: (async () => ({ agentManifestOption: "agent" }) as never) as never,
    })
    expect(out.ok).toBe(true)
    if (out.ok) {
      expect(out.defaults.options).toEqual({ agent: path })
      // A manifest-native adapter takes the path, not rendered instructions.
      expect(out.defaults.instructions).toBeUndefined()
      expect(out.defaults.systemPrompt).toBeUndefined()
    }
  })

  it("a caller model override wins over the manifest's model", async () => {
    const root = await mktmp()
    await writeAgent(root, "reviewer")
    const out = await loadAgentManifestDefaults(join(root, ".agents", "reviewer", "AGENT.md"), {
      adapter: "opencode",
      modelOverride: "caller-model",
    })
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.defaults.model).toBe("caller-model")
  })

  it("returns a clear typed error for a missing manifest", async () => {
    const root = await mktmp()
    const out = await loadAgentManifestDefaults(join(root, ".agents", "ghost", "AGENT.md"), {
      adapter: "opencode",
    })
    expect(out.ok).toBe(false)
    if (!out.ok) {
      expect(out.code).toBe("agent_manifest_unreadable")
      expect(out.message).toContain("ghost")
    }
  })
})

/** Write a synthetic AGENT.md whose frontmatter carries `extra` lines verbatim. */
async function writeAgentWith(root: string, id: string, extra: string[]): Promise<string> {
  const dir = join(root, ".agents", id)
  await mkdir(dir, { recursive: true })
  const path = join(dir, "AGENT.md")
  await writeFile(
    path,
    ["---", "schema: agent/v1", `id: ${id}`, `description: Agent ${id}`, "model: test-model", ...extra, "---", "", `You are ${id}.`].join("\n") + "\n",
    "utf8",
  )
  return path
}

async function clerkLevelOf(extra: string[]) {
  const root = await mktmp()
  const path = await writeAgentWith(root, "probe", extra)
  const out = await loadAgentManifestDefaults(path, { adapter: "opencode" })
  expect(out.ok).toBe(true)
  if (!out.ok) throw new Error("manifest did not load")
  return out.defaults.hooks?.clerk
}

describe("AGENT `on: {turn-end: session:clerk-pass}` enables the clerk", () => {
  it("a turn-end session:clerk-pass entry yields an enabled clerk config", async () => {
    const level = await clerkLevelOf(["on:", "  turn-end: session:clerk-pass"])
    expect(level).toEqual({ enabled: true })
    expect(resolveClerkHookConfig({ agent: level }).config.enabled).toBe(true)
  })

  it("without the entry there is no clerk config and the clerk stays disabled", async () => {
    const level = await clerkLevelOf([])
    expect(level).toBeUndefined()
    expect(resolveClerkHookConfig({ agent: level }).config.enabled).toBe(false)
  })

  it("recognises the per-turn alias, the object form and the array form", async () => {
    expect(await clerkLevelOf(["on:", "  per-turn: session:clerk-pass"])).toEqual({ enabled: true })
    expect(await clerkLevelOf(["on:", "  turn-end:", "    action: session:clerk-pass"])).toEqual({ enabled: true })
    expect(await clerkLevelOf(["on:", "  turn-end:", "    - session:archive", "    - session:clerk-pass"])).toEqual({
      enabled: true,
    })
  })

  it("ignores another action on turn-end and the clerk action on another event", async () => {
    expect(await clerkLevelOf(["on:", "  turn-end: session:archive"])).toBeUndefined()
    expect(await clerkLevelOf(["on:", "  turn-start: session:clerk-pass"])).toBeUndefined()
  })

  it("keeps the config of metadata.hooks.clerk and adds only the enable", async () => {
    const level = await clerkLevelOf([
      "on:",
      "  turn-end: session:clerk-pass",
      "metadata:",
      "  hooks:",
      "    clerk:",
      "      debounceMs: 30000",
      "      run:",
      "        routine: steward",
    ])
    expect(level).toEqual({ enabled: true, debounceMs: 30_000, run: { routine: "steward" } })
  })

  it("metadata.hooks.clerk without the on entry is unchanged: it does not enable the clerk", async () => {
    const level = await clerkLevelOf(["metadata:", "  hooks:", "    clerk:", "      debounceMs: 30000"])
    expect(level).toEqual({ debounceMs: 30_000 })
    expect(resolveClerkHookConfig({ agent: level }).config.enabled).toBe(false)
  })

  it("metadata.hooks.clerk.enabled stays authoritative in both directions", async () => {
    const enabled = await clerkLevelOf(["metadata:", "  hooks:", "    clerk:", "      enabled: true"])
    expect(enabled).toEqual({ enabled: true })
    const disabled = await clerkLevelOf([
      "on:",
      "  turn-end: session:clerk-pass",
      "metadata:",
      "  hooks:",
      "    clerk:",
      "      enabled: false",
    ])
    expect(disabled).toEqual({ enabled: false })
  })
})

describe("loadAgentManifestDefaults - imported server tool filters", () => {
  it("carries a manifest's filters on non-daemon servers as importToolFilters, with no 'not applied' warning", async () => {
    const root = await mktmp()
    const dir = join(root, ".agents", "reader")
    await mkdir(dir, { recursive: true })
    const path = join(dir, "AGENT.md")
    await writeFile(
      path,
      [
        "---",
        "schema: agent/v1",
        "id: reader",
        "description: Reads docs",
        "model: test-model",
        "tools:",
        "  - read_file",
        "  - { kind: mcp, server: docs, allow: [search], deny: [delete] }",
        "  - { kind: mcp, server: wiki }",
        "---",
        "",
        "You read docs.",
      ].join("\n") + "\n",
      "utf8",
    )
    const out = await loadAgentManifestDefaults(path, { adapter: "opencode" })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.defaults.importToolFilters).toEqual({
      docs: { allowTools: ["search"], denyTools: ["delete"] },
      wiki: {},
    })
    expect(out.defaults.warnings.join("\n")).not.toMatch(/not applied/)
  })
})
