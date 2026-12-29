/**
 * `agentproto app install` integrity / build-consent flags: misuse is
 * rejected locally (exit 2) before any daemon round-trip, so these cases
 * never need a running daemon.
 */

import { describe, it, expect, afterEach, vi } from "vitest"

import { runAppInstall } from "../commands/app.js"
import { isWorktreeRepointRefusal } from "../commands/maintain.js"

afterEach(() => {
  vi.restoreAllMocks()
})

async function stderrOf(args: string[]): Promise<{ code: number; err: string }> {
  const writes: string[] = []
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    writes.push(String(chunk))
    return true
  })
  const code = await runAppInstall(args)
  return { code, err: writes.join("") }
}

describe("app install flag validation", () => {
  it("rejects --allow-build on a .agentapp URL", async () => {
    const { code, err } = await stderrOf(["https://example.com/x.agentapp", "--allow-build"])
    expect(code).toBe(2)
    expect(err).toContain("--allow-build only applies to git URLs")
  })

  it("rejects --sha on a .agentapp URL and --sha256 on a git URL", async () => {
    const bundle = await stderrOf(["https://example.com/x.agentapp", "--sha", "abc"])
    expect(bundle.code).toBe(2)
    expect(bundle.err).toContain("--sha256")
    const git = await stderrOf(["https://example.com/repo.git", "--sha256", "abc"])
    expect(git.code).toBe(2)
    expect(git.err).toContain("pin a git URL with --sha")
  })

  it("rejects --repoint on a URL or a .agentapp (local dir only)", async () => {
    const git = await stderrOf(["https://example.com/repo.git", "--repoint"])
    expect(git.code).toBe(2)
    expect(git.err).toContain("--repoint only applies to a local app dir")
    expect((await stderrOf(["./x.agentapp", "--repoint"])).code).toBe(2)
  })

  it("maintain/steward recognise the daemon's worktree re-point refusal, and nothing else", () => {
    expect(isWorktreeRepointRefusal(new Error('app_install: worktree-repoint-refused: "@a/b" is installed from ...'))).toBe(true)
    expect(isWorktreeRepointRefusal(new Error("app_install: unknown daemon tool id(s)"))).toBe(false)
    expect(isWorktreeRepointRefusal("worktree-repoint-refused")).toBe(false)
  })

  it("rejects git-only flags and --sha256 on a local dir", async () => {
    expect((await stderrOf(["./some-dir", "--allow-build"])).code).toBe(2)
    expect((await stderrOf(["./some-dir", "--sha256", "abc"])).code).toBe(2)
  })
})

describe("daemonInstallNotice", () => {
  it("names the daemon that answers and says HOME does not pick it", async () => {
    const { daemonInstallNotice } = await import("../commands/app.js")
    const text = daemonInstallNotice("http://127.0.0.1:18790/mcp")
    expect(text).toContain("http://127.0.0.1:18790/mcp")
    expect(text).toContain("its own registry")
    expect(text).toContain("daemon.port")
  })

  it("is said only from a home of its own", async () => {
    const { homeLooksIsolated } = await import("../commands/app.js")
    expect(homeLooksIsolated({ HOME: "/home/a" }, "/home/a")).toBe(false)
    expect(homeLooksIsolated({ HOME: "/work/fresh-home" }, "/home/a")).toBe(true)
    expect(homeLooksIsolated({ HOME: "/home/a", AGENTPROTO_HOME: "/x/ap" }, "/home/a")).toBe(true)
    expect(homeLooksIsolated({ HOME: "/home/a", AGENTPROTO_HOME: " " }, "/home/a")).toBe(false)
  })
})

describe("app address", () => {
  it("is the daemon origin plus the app's page, whatever path the MCP address has", async () => {
    const { appAddress } = await import("../commands/app.js")
    expect(appAddress("http://127.0.0.1:18790/mcp", "my-tool")).toBe("http://127.0.0.1:18790/apps/my-tool/ui/")
    expect(appAddress("http://127.0.0.1:19001/mcp", "@acme/widgets")).toBe(
      "http://127.0.0.1:19001/apps/%40acme%2Fwidgets/ui/",
    )
  })
})
