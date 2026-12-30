/**
 * Every committed discovery fixture is read through the real source registry
 * for its OS layout. A fixture added or changed without a matching expectation
 * fails here.
 */
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { discoverMcps, MCP_SOURCE_IDS, type McpPlatform } from "../discovery/index.js"

const FIXTURES = fileURLToPath(new URL("./fixtures/discovery", import.meta.url))
const PLATFORMS: McpPlatform[] = ["linux", "macos", "windows"]
const homes: string[] = []

async function tempHome(label: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), `agp-discovery-${label}-`))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

const EXPECTED: Record<string, Partial<Record<McpPlatform, string[]>>> = {
  antigravity: {
    linux: ["fixture-antigravity", "fixture-antigravity-http"],
    macos: ["fixture-antigravity", "fixture-antigravity-http"],
    windows: ["fixture-antigravity", "fixture-antigravity-http"],
  },
  "claude-code": {
    linux: ["fixture-claude-code", "fixture-claude-code-project"],
    macos: ["fixture-claude-code", "fixture-claude-code-project"],
    windows: ["fixture-claude-code", "fixture-claude-code-project"],
  },
  "claude-desktop": {
    linux: ["fixture-claude-desktop"],
    macos: ["fixture-claude-desktop"],
    windows: ["fixture-claude-desktop"],
  },
  codex: {
    linux: ["fixture-codex", "fixture-codex-http"],
    macos: ["fixture-codex", "fixture-codex-http"],
    windows: ["fixture-codex", "fixture-codex-http"],
  },
  copilot: {
    linux: ["fixture-copilot"],
    macos: ["fixture-copilot"],
    windows: ["fixture-copilot"],
  },
  cursor: {
    linux: ["fixture-cursor", "fixture-cursor-http"],
    macos: ["fixture-cursor", "fixture-cursor-http"],
    windows: ["fixture-cursor", "fixture-cursor-http"],
  },
  "gemini-cli": {
    linux: ["fixture-gemini", "fixture-gemini-http"],
    macos: ["fixture-gemini", "fixture-gemini-http"],
    windows: ["fixture-gemini", "fixture-gemini-http"],
  },
  goose: {
    linux: ["fixture-goose", "fixture-goose-http"],
    macos: ["fixture-goose", "fixture-goose-http"],
    windows: ["fixture-goose", "fixture-goose-http"],
  },
  opencode: {
    linux: ["fixture-opencode", "fixture-opencode-http", "fixture-opencode-jsonc"],
    macos: ["fixture-opencode-direct", "fixture-opencode-http", "fixture-opencode-jsonc"],
    windows: ["fixture-opencode", "fixture-opencode-http", "fixture-opencode-jsonc"],
  },
  vscode: {
    linux: ["fixture-vscode-profile"],
    macos: ["fixture-vscode-profile"],
    windows: ["fixture-vscode-profile"],
  },
  windsurf: {
    linux: ["fixture-windsurf-cortex", "fixture-windsurf-stable", "fixture-windsurf-next"],
    macos: ["fixture-windsurf-cortex", "fixture-windsurf-stable", "fixture-windsurf-next"],
    windows: ["fixture-windsurf-cortex", "fixture-windsurf-stable", "fixture-windsurf-next"],
  },
  zed: {
    linux: ["fixture-zed", "fixture-zed-http"],
    macos: ["fixture-zed", "fixture-zed-http"],
    windows: ["fixture-zed", "fixture-zed-http"],
  },
}

describe("MCP discovery fixtures", () => {
  it("covers the full source registry", async () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...MCP_SOURCE_IDS].sort())
    const dirs = (await readdir(FIXTURES, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name !== "workspace")
      .map(entry => entry.name)
      .sort()
    expect(dirs).toEqual(Object.keys(EXPECTED).sort())
  })

  for (const source of Object.keys(EXPECTED)) {
    for (const platform of PLATFORMS) {
      it(`${source} reads every ${platform} fixture`, async () => {
        const home = await tempHome(`${source}-${platform}`)
        const src = join(FIXTURES, source, platform)
        await cp(src, home, { recursive: true })
        const found = await discoverMcps({ home, platform, env: {} })
        const names = found
          .filter(entry => entry.source === source)
          .map(entry => entry.name)
          .sort()
        expect(names).toEqual([...(EXPECTED[source]?.[platform] ?? [])].sort())
        expect(found.some(entry => entry.source === "workspace")).toBe(false)
      })
    }
  }

  it("reads workspace .vscode/mcp.json servers and keeps mcpServers", async () => {
    const home = await tempHome("workspace")
    const workspace = join(home, "project")
    await cp(join(FIXTURES, "workspace", "demo"), workspace, { recursive: true })
    await mkdir(join(home, ".agentproto"), { recursive: true })
    await writeFile(
      join(home, ".agentproto", "workspaces.json"),
      JSON.stringify({
        version: 1,
        workspaces: [{ slug: "demo", path: workspace, addedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
      }),
    )
    const found = (await discoverMcps({ home, platform: "linux", env: {} })).filter(entry => entry.source === "workspace")
    expect(found.map(entry => entry.name).sort()).toEqual([
      "fixture-workspace-cursor",
      "fixture-workspace-mcp",
      "fixture-workspace-vscode",
    ])
    expect(found.find(entry => entry.name === "fixture-workspace-vscode")).toMatchObject({
      type: "stdio",
      scope: "workspace:demo",
      command: "npx",
      args: ["-y", "fixture-workspace-vscode-mcp"],
      env: { FIXTURE_TOKEN: "fixture-fake-env-workspace-vscode" },
    })
  })

  it("isolates workspace discovery to the explicit home, not the daemon home", async () => {
    const home = await tempHome("isolated")
    const workspace = join(home, "project")
    await cp(join(FIXTURES, "workspace", "demo"), workspace, { recursive: true })
    await mkdir(join(home, ".agentproto"), { recursive: true })
    await writeFile(
      join(home, ".agentproto", "workspaces.json"),
      JSON.stringify({
        version: 1,
        workspaces: [{ slug: "demo", path: workspace, addedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
      }),
    )
    const prevHome = process.env.HOME
    const other = await tempHome("other-home")
    process.env.HOME = other
    try {
      const found = (await discoverMcps({ home, platform: "linux", env: {} })).filter(entry => entry.source === "workspace")
      expect(found.map(entry => entry.name).sort()).toEqual([
        "fixture-workspace-cursor",
        "fixture-workspace-mcp",
        "fixture-workspace-vscode",
      ])
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  })

  it("parse errors do not leak file content and do not block other sources", async () => {
    const home = await tempHome("parse-leak")
    const secret = "sk-FAKESECRET-LEAK-999999"
    // Broken JSON (claude-desktop) containing a secret.
    await mkdir(join(home, ".config", "Claude"), { recursive: true })
    await writeFile(join(home, ".config", "Claude", "claude_desktop_config.json"), `{"mcpServers": {"bad": "${secret}"`, "utf8")
    // Broken YAML (goose) containing a secret.
    await mkdir(join(home, ".config", "goose"), { recursive: true })
    await writeFile(join(home, ".config", "goose", "config.yaml"), `extensions:\n  bad:\n    cmd: "${secret}\n`, "utf8")
    // A valid source should still be discovered.
    await cp(join(FIXTURES, "claude-code", "linux"), home, { recursive: true })

    const warnings: string[] = []
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    })
    try {
      const found = await discoverMcps({ home, platform: "linux", env: {} })
      expect(found.some(entry => entry.source === "claude-code")).toBe(true)
      expect(found.some(entry => entry.source === "claude-desktop")).toBe(false)
      expect(found.some(entry => entry.source === "goose")).toBe(false)
      const joined = warnings.join("\n")
      expect(joined).not.toContain(secret)
      expect(joined).toContain("claude-desktop")
      expect(joined).toContain("goose")
    } finally {
      spy.mockRestore()
    }
  })

  it("without explicit home, workspace discovery follows AGENTPROTO_HOME default path", async () => {
    const root = await tempHome("agentproto-home")
    const workspace = join(root, "project")
    await cp(join(FIXTURES, "workspace", "demo"), workspace, { recursive: true })
    await mkdir(join(root, ".agentproto"), { recursive: true })
    await writeFile(
      join(root, ".agentproto", "workspaces.json"),
      JSON.stringify({
        version: 1,
        workspaces: [{ slug: "demo", path: workspace, addedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
      }),
    )
    const prevHome = process.env.HOME
    const prevAgentprotoHome = process.env.AGENTPROTO_HOME
    const other = await tempHome("other-home")
    process.env.HOME = other
    process.env.AGENTPROTO_HOME = join(root, ".agentproto")
    try {
      const found = (await discoverMcps({ platform: "linux", env: {} })).filter(entry => entry.source === "workspace")
      expect(found.map(entry => entry.name).sort()).toEqual([
        "fixture-workspace-cursor",
        "fixture-workspace-mcp",
        "fixture-workspace-vscode",
      ])
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prevAgentprotoHome
    }
  })

  it("launch approval reads only claude-code and codex, never other source files", async () => {
    const home = await tempHome("launch-approval")
    for (const source of Object.keys(EXPECTED)) {
      const src = join(FIXTURES, source, "linux")
      await cp(src, home, { recursive: true }).catch(() => {})
    }
    // A broken claude-desktop config would warn if read.
    const brokenDir = join(home, ".config", "Claude")
    await mkdir(brokenDir, { recursive: true })
    await writeFile(join(brokenDir, "claude_desktop_config.json"), "{ not json", "utf8")

    const warnings: string[] = []
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    })
    try {
      const found = await discoverMcps({ home, platform: "linux", env: {}, launchApprovalOnly: true })
      const sources = [...new Set(found.map(entry => entry.source))].sort()
      expect(sources).toEqual(["claude-code", "codex"])
      expect(found.some(entry => entry.source === "workspace")).toBe(false)
      // No other source's files were read (the broken claude-desktop file would have warned).
      expect(warnings.some(line => line.includes("claude-desktop"))).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })
})
