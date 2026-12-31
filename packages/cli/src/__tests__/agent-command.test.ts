/**
 * Tests for `agentproto agent create` / `agentproto agent list`
 * (`commands/agent.ts`). Hermetic — each case writes into a temp dir and
 * cleans up; no daemon.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import matter from "gray-matter"

import { runAgentCreate, runAgentList, listAgentsFromDir } from "../commands/agent.js"

const tmpRoots: string[] = []

async function mktmp(prefix = "cli-agent-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

/** The installation's settings: a temp `$AGENTPROTO_HOME` with a default agent model. */
let home: string
beforeEach(async () => {
  home = await mktmp("cli-agent-home-")
  process.env.AGENTPROTO_HOME = home
  await writeFile(join(home, "config.json"), JSON.stringify({ models: { "agent.default": "openai/gpt-5.5" } }), "utf8")
})

afterEach(async () => {
  delete process.env.AGENTPROTO_HOME
  vi.restoreAllMocks()
  for (const p of tmpRoots) await rm(p, { recursive: true, force: true })
  tmpRoots.length = 0
})

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk)
    return true
  })
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk)
    return true
  })
  const code = await run()
  return { code, stdout, stderr }
}

describe("agentproto agent create", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mktmp()
  })

  it("renders a valid agent/v1 AGENT.md at .agents/<slug>/AGENT.md", async () => {
    const { code, stdout } = await capture(() => runAgentCreate(["reviewer", dir]))
    expect(code).toBe(0)
    const path = join(dir, ".agents", "reviewer", "AGENT.md")
    expect(stdout).toContain(path)
    const raw = await readFile(path, "utf8")
    const fm = matter(raw).data as Record<string, unknown>
    expect(fm.schema).toBe("agent/v1")
    expect(fm.id).toBe("reviewer")
    expect(fm.description).toBe("Agent reviewer.")
    expect(fm.model).toBe("openai/gpt-5.5")
    // No `tools` key: a key is a declaration, and an empty one would give the agent no daemon tool.
    expect(Object.hasOwn(fm, "tools")).toBe(false)
    expect(fm.skills).toEqual([])
  })

  it("honours --model / --description", async () => {
    const code = await (await capture(() => runAgentCreate(["writer", dir, "--model", "gpt-x", "--description", "Writes."]))).code
    expect(code).toBe(0)
    const fm = matter(await readFile(join(dir, ".agents", "writer", "AGENT.md"), "utf8")).data as Record<string, unknown>
    expect(fm.model).toBe("gpt-x")
    expect(fm.description).toBe("Writes.")
  })

  it("refuses to overwrite without --force", async () => {
    await capture(() => runAgentCreate(["dup", dir]))
    const { code, stderr } = await capture(() => runAgentCreate(["dup", dir]))
    expect(code).toBe(1)
    expect(stderr).toContain("already exists")
  })

  it("overwrites with --force", async () => {
    await capture(() => runAgentCreate(["dup", dir, "--description", "first"]))
    const { code } = await capture(() => runAgentCreate(["dup", dir, "--force", "--description", "second"]))
    expect(code).toBe(0)
    const fm = matter(await readFile(join(dir, ".agents", "dup", "AGENT.md"), "utf8")).data as Record<string, unknown>
    expect(fm.description).toBe("second")
  })

  it("rejects an invalid slug with exit 1", async () => {
    const { code, stderr } = await capture(() => runAgentCreate(["BAD ID", dir]))
    expect(code).toBe(1)
    expect(stderr).toMatch(/defineAgent/i)
  })
})

describe("agentproto agent create without a model setting", () => {
  it("falls back to the former built-in model with a warning on stderr and exit 0", async () => {
    await writeFile(join(home, "config.json"), "{}", "utf8")
    const dir = await mktmp()
    const { code, stdout, stderr } = await capture(() => runAgentCreate(["reviewer", dir]))
    expect(code).toBe(0)
    const fm = matter(await readFile(join(dir, ".agents", "reviewer", "AGENT.md"), "utf8")).data as Record<string, unknown>
    expect(fm.model).toBe("claude-sonnet-5")
    expect(stdout).toContain("created agent 'reviewer'")
    expect(stderr).toMatch(/no default model is set/)
    expect(stderr).toContain("claude-sonnet-5")
    expect(stderr).toContain("agentproto config set models.agent.default <model-id>")
  })

  it("falls back and names the presets when they disagree", async () => {
    await writeFile(join(home, "config.json"), "{}", "utf8")
    await writeFile(
      join(home, "harness-presets.json"),
      JSON.stringify({
        version: 1,
        presets: [
          { id: "p0", name: "P0", harnessSlug: "opencode", defaultModel: "opencode/kimi", isDefault: true },
          { id: "p1", name: "P1", harnessSlug: "codex", defaultModel: "gpt-5.5", isDefault: true },
        ],
      }),
      "utf8",
    )
    const dir = await mktmp()
    const { code, stderr } = await capture(() => runAgentCreate(["reviewer", dir]))
    expect(code).toBe(0)
    const fm = matter(await readFile(join(dir, ".agents", "reviewer", "AGENT.md"), "utf8")).data as Record<string, unknown>
    expect(fm.model).toBe("claude-sonnet-5")
    expect(stderr).toMatch(/name different models \(.*opencode\/kimi.*gpt-5\.5/s)
  })
})

describe("agentproto agent create --grant", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mktmp()
  })

  it("writes no actions block by default (the create_tool right stays closed)", async () => {
    const { code } = await capture(() => runAgentCreate(["plain", dir]))
    expect(code).toBe(0)
    const fm = matter(await readFile(join(dir, ".agents", "plain", "AGENT.md"), "utf8")).data as Record<string, unknown>
    expect(fm.actions).toBeUndefined()
  })

  it("writes actions.granted: [create_tool] with --grant create_tool", async () => {
    const { code } = await capture(() => runAgentCreate(["toolsmith", dir, "--grant", "create_tool"]))
    expect(code).toBe(0)
    const fm = matter(await readFile(join(dir, ".agents", "toolsmith", "AGENT.md"), "utf8")).data as {
      actions?: { granted?: unknown[] }
    }
    expect(fm.actions?.granted).toEqual(["create_tool"])
  })

  it("accepts --grant more than once", async () => {
    const { code } = await capture(() =>
      runAgentCreate(["toolsmith", dir, "--grant", "create_tool", "--grant", "delete_tool"]),
    )
    expect(code).toBe(0)
    const fm = matter(await readFile(join(dir, ".agents", "toolsmith", "AGENT.md"), "utf8")).data as {
      actions?: { granted?: unknown[] }
    }
    expect(fm.actions?.granted).toEqual(["create_tool", "delete_tool"])
  })

  it("rejects an empty --grant value", async () => {
    const { code, stderr } = await capture(() => runAgentCreate(["toolsmith", dir, "--grant", ""]))
    expect(code).toBe(1)
    expect(stderr).toMatch(/--grant/)
  })
})

describe("agentproto agent list", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mktmp()
  })

  it("prints nothing-special when there are no agents", async () => {
    const { code, stdout } = await capture(() => runAgentList([dir]))
    expect(code).toBe(0)
    expect(stdout).toContain("no agents under")
  })

  it("lists created agents with id and path", async () => {
    await capture(() => runAgentCreate(["a1", dir]))
    await capture(() => runAgentCreate(["a2", dir]))
    const { code, stdout } = await capture(() => runAgentList([dir]))
    expect(code).toBe(0)
    expect(stdout).toContain(`a1 -> ${join(dir, ".agents", "a1", "AGENT.md")}`)
    expect(stdout).toContain(`a2 -> ${join(dir, ".agents", "a2", "AGENT.md")}`)
  })

  it("surfaces name/version when the frontmatter carries them", async () => {
    const agentDir = join(dir, ".agents", "named")
    await mkdir(agentDir, { recursive: true })
    await writeFile(
      join(agentDir, "AGENT.md"),
      "---\nschema: agent/v1\nid: named\ndescription: x\nmodel: m\nname: Pretty\nversion: 2.0.0\n---\nbody\n",
      "utf8",
    )
    const rows = await listAgentsFromDir(dir)
    expect(rows).toEqual([
      { id: "named", path: join(agentDir, "AGENT.md"), name: "Pretty", version: "2.0.0" },
    ])
  })

  it("skips entries without an AGENT.md", async () => {
    await mkdir(join(dir, ".agents", "empty"), { recursive: true })
    expect(await listAgentsFromDir(dir)).toEqual([])
  })
})
