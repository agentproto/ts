import { describe, it, expect, afterEach } from "vitest"
import { mkdtemp, rm, writeFile, mkdir, readFile, lstat, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { runTool } from "@agentproto/driver"
import { provisionWorktreeTool, cleanupWorktreeTool, runGateTool } from "../tools/index.js"
import { worktreeProvider } from "../provider/worktree-provider.js"
import { execGit, execArgv } from "../exec.js"
import { runWithProvisionContext } from "../provision-scheduler.js"
import { WorktreeNotRemovableError } from "../provider/bodies/cleanup-worktree.body.js"
import { readWorktreeMarker } from "../provenance.js"

const candidates = [worktreeProvider]

/** A disposable git repo with one commit on `main`, for real (non-mocked) git-worktree ops. */
async function makeTempRepo(): Promise<string> {
  const repoRoot = await mkdtemp(join(tmpdir(), "wt-tool-repo-"))
  await execGit(repoRoot, ["init", "-b", "main"])
  await execGit(repoRoot, ["config", "user.email", "test@example.com"])
  await execGit(repoRoot, ["config", "user.name", "Test"])
  await writeFile(join(repoRoot, "README.md"), "hello\n")
  await execGit(repoRoot, ["add", "."])
  await execGit(repoRoot, ["commit", "-m", "init"])
  return repoRoot
}

describe("worktree.provision + worktree.cleanup (real git, disposable repo)", () => {
  const cleanupPaths: string[] = []
  afterEach(async () => {
    while (cleanupPaths.length) {
      const p = cleanupPaths.pop()!
      await rm(p, { recursive: true, force: true })
    }
  })

  it("creates a real worktree on a new branch, then removes it", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "test-feature" },
    })
    cleanupPaths.push(provisioned.cwd)
    expect(provisioned.branch).toBe("wt/test-feature")
    expect(provisioned.cwd).toContain("_worktrees/test-feature")
    const marker = await readFile(join(provisioned.cwd, "README.md"), "utf8")
    expect(marker).toBe("hello\n")

    const cleaned = await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, branch: provisioned.branch, deleteBranch: true },
    })
    expect(cleaned).toEqual({ removed: true })

    const branches = await execGit(repoRoot, ["branch", "--list", "wt/test-feature"])
    expect(branches.stdout.trim()).toBe("")
  })

  it("honours explicit `branch` and `dir` inputs instead of the wt/<slug> / _worktrees default (v0.2.0)", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const customDir = join(await mkdtemp(join(tmpdir(), "wt-custom-dir-")), "somewhere-else")
    cleanupPaths.push(dirname(customDir))

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "test-feature", branch: "feat/custom", dir: customDir },
    })
    expect(provisioned.branch).toBe("feat/custom")
    expect(provisioned.cwd).toBe(customDir)

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, branch: provisioned.branch, deleteBranch: true },
    })
  })

  it("writes the PR-B creation-provenance marker into the worktree's private gitdir", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "with-marker" },
    })
    cleanupPaths.push(provisioned.cwd)

    const marker = await readWorktreeMarker(repoRoot, provisioned.cwd)
    expect(marker).not.toBeNull()
    expect(marker?.worktreeId).toMatch(/^wt_/)
    expect(marker?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(marker?.createdBySessionId).toBeUndefined()

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd },
    })
  })

  it("runs depsCmd inside the new worktree", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        base: "main",
        slug: "with-deps",
        depsCmd: "node -e \"require('fs').writeFileSync('deps-ran.txt','ok')\"",
      },
    })
    cleanupPaths.push(provisioned.cwd)
    const marker = await readFile(join(provisioned.cwd, "deps-ran.txt"), "utf8")
    expect(marker).toBe("ok")

    // depsCmd's output is an untracked file — authorize discarding it.
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("symlinks linkPaths from the host repo into the worktree, before depsCmd", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    // A gitignored, host-only dir a fresh worktree wouldn't carry.
    await mkdir(join(repoRoot, "node_modules", "dep"), { recursive: true })
    await writeFile(join(repoRoot, "node_modules", "dep", "index.js"), "module.exports = 1\n")
    await writeFile(join(repoRoot, ".gitignore"), "node_modules\n")

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        base: "main",
        slug: "with-links",
        linkPaths: ["node_modules"],
        // Proves the link exists BEFORE depsCmd: reads through the symlink.
        depsCmd:
          "node -e \"require('fs').writeFileSync('linked.txt', require('fs').readFileSync('node_modules/dep/index.js','utf8'))\"",
      },
    })
    cleanupPaths.push(provisioned.cwd)

    const linkStat = await lstat(join(provisioned.cwd, "node_modules"))
    expect(linkStat.isSymbolicLink()).toBe(true)
    const seenByDeps = await readFile(join(provisioned.cwd, "linked.txt"), "utf8")
    expect(seenByDeps).toBe("module.exports = 1\n")

    // The symlink + depsCmd's output are untracked — authorize discarding them.
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("falls back to agentproto.json's declarative depsCmd when the tool input omits it", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({
        worktree: {
          depsCmd: "node -e \"require('fs').writeFileSync('deps-ran.txt','from-config')\"",
        },
      }),
    )
    await execGit(repoRoot, ["add", "agentproto.json"])
    await execGit(repoRoot, ["commit", "-m", "declare depsCmd"])

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "config-deps" },
    })
    cleanupPaths.push(provisioned.cwd)
    const marker = await readFile(join(provisioned.cwd, "deps-ran.txt"), "utf8")
    expect(marker).toBe("from-config")

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("an explicit depsCmd input wins over agentproto.json's declared default", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({
        worktree: {
          depsCmd: "node -e \"require('fs').writeFileSync('from-config.txt','x')\"",
        },
      }),
    )
    await execGit(repoRoot, ["add", "agentproto.json"])
    await execGit(repoRoot, ["commit", "-m", "declare depsCmd"])

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        base: "main",
        slug: "explicit-wins",
        depsCmd: "node -e \"require('fs').writeFileSync('from-input.txt','y')\"",
      },
    })
    cleanupPaths.push(provisioned.cwd)
    const marker = await readFile(join(provisioned.cwd, "from-input.txt"), "utf8")
    expect(marker).toBe("y")
    await expect(access(join(provisioned.cwd, "from-config.txt"))).rejects.toThrow()

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("warns when provisioning from a shallow source checkout but still completes", async () => {
    const source = await makeTempRepo()
    cleanupPaths.push(source)
    const shallowParent = await mkdtemp(join(tmpdir(), "wt-shallow-source-"))
    cleanupPaths.push(shallowParent)
    const shallow = join(shallowParent, "clone")
    await execGit(shallowParent, ["clone", "--depth", "1", `file://${source}`, shallow])

    const out: string[] = []
    const warns: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")) }
    const setupLogPath = join(shallowParent, "nested", "logs", "setup.log")
    try {
      const provisioned = await runWithProvisionContext(
        { onOutput: (text) => out.push(text) },
        () =>
          runTool({
            tool: provisionWorktreeTool,
            candidates,
            input: {
              repoRoot: shallow,
              base: "main",
              slug: "from-shallow",
              setupLogPath,
              depsCmd: "node -e \"require('fs').writeFileSync('deps.txt','ok')\"",
            },
          }),
      )
      cleanupPaths.push(provisioned.cwd)

      expect(await readFile(join(provisioned.cwd, "deps.txt"), "utf8")).toBe("ok")
      const output = out.join("")
      expect(output).toContain("source checkout is shallow")
      expect(output).toContain("fetch --unshallow")
      expect(warns.join("\n")).toContain("source checkout is shallow")

      const log = await readFile(setupLogPath, "utf8")
      expect(log).toContain("source checkout is shallow")
      expect(log).toContain("fetch --unshallow")

      await runTool({
        tool: cleanupWorktreeTool,
        candidates,
        input: { repoRoot: shallow, cwd: provisioned.cwd, discardUntracked: true },
      })
    } finally {
      console.warn = origWarn
    }
  })

  it("warns on stderr when provisioning a shallow source checkout without a provision context", async () => {
    const source = await makeTempRepo()
    cleanupPaths.push(source)
    const shallowParent = await mkdtemp(join(tmpdir(), "wt-shallow-nocontext-"))
    cleanupPaths.push(shallowParent)
    const shallow = join(shallowParent, "clone")
    await execGit(shallowParent, ["clone", "--depth", "1", `file://${source}`, shallow])

    const warns: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")) }
    try {
      const provisioned = await runTool({
        tool: provisionWorktreeTool,
        candidates,
        input: {
          repoRoot: shallow,
          base: "main",
          slug: "from-shallow-nocontext",
        },
      })
      cleanupPaths.push(provisioned.cwd)
      expect(warns.join("\n")).toContain("source checkout is shallow")
      expect(warns.join("\n")).toContain("fetch --unshallow")
    } finally {
      console.warn = origWarn
    }
  })

  it("falls back to agentproto.json's declarative linkPaths when the tool input omits it", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    await mkdir(join(repoRoot, "node_modules", "dep"), { recursive: true })
    await writeFile(join(repoRoot, "node_modules", "dep", "index.js"), "module.exports = 1\n")
    await writeFile(join(repoRoot, ".gitignore"), "node_modules\n")
    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({ worktree: { linkPaths: ["node_modules"] } }),
    )
    await execGit(repoRoot, ["add", "agentproto.json", ".gitignore"])
    await execGit(repoRoot, ["commit", "-m", "declare linkPaths"])

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "config-links" },
    })
    cleanupPaths.push(provisioned.cwd)
    const linkStat = await lstat(join(provisioned.cwd, "node_modules"))
    expect(linkStat.isSymbolicLink()).toBe(true)

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("runSetup: false also skips the agentproto.json depsCmd/linkPaths fallback", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({
        worktree: { depsCmd: "node -e \"require('fs').writeFileSync('deps-ran.txt','x')\"" },
      }),
    )
    await execGit(repoRoot, ["add", "agentproto.json"])
    await execGit(repoRoot, ["commit", "-m", "declare depsCmd"])

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "no-setup-skips-deps", runSetup: false },
    })
    cleanupPaths.push(provisioned.cwd)
    await expect(access(join(provisioned.cwd, "deps-ran.txt"))).rejects.toThrow()

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd },
    })
  })

  it("leaves an already-present path untouched instead of clobbering it", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    // README.md is tracked, so the fresh worktree already has it — a link for
    // it must be a no-op (keep the checked-out file, not a symlink to host).
    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "no-clobber", linkPaths: ["README.md"] },
    })
    cleanupPaths.push(provisioned.cwd)

    const stat = await lstat(join(provisioned.cwd, "README.md"))
    expect(stat.isSymbolicLink()).toBe(false)
    const content = await readFile(join(provisioned.cwd, "README.md"), "utf8")
    expect(content).toBe("hello\n")

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd },
    })
  })

  it("copies gitignored secrets matching copyGlobs into the worktree", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    await mkdir(join(repoRoot, "envs", "prod"), { recursive: true })
    await writeFile(join(repoRoot, "envs", "prod", ".env.local"), "SECRET=1\n")
    await writeFile(join(repoRoot, ".gitignore"), "envs/**/.env.local\n")

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        base: "main",
        slug: "with-secrets",
        copyGlobs: ["envs/**/.env.local"],
      },
    })
    cleanupPaths.push(provisioned.cwd)
    const copied = await readFile(join(provisioned.cwd, "envs", "prod", ".env.local"), "utf8")
    expect(copied).toBe("SECRET=1\n")

    // The test's own .gitignore is never committed to "main", so the new
    // worktree's checkout doesn't have it — the copied secret shows up
    // genuinely untracked here (a repo that commits its .gitignore, the
    // common case, wouldn't need this flag for this file).
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("writeFiles 'create' mode writes a new file before depsCmd, never clobbering an existing one", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        base: "main",
        slug: "with-write-files",
        writeFiles: [
          { path: "generated.cfg", content: "answer=42\n" },
          // README.md is tracked, so this entry must be a no-op.
          { path: "README.md", content: "clobbered\n" },
        ],
        // Proves the file exists BEFORE depsCmd runs.
        depsCmd:
          "node -e \"require('fs').copyFileSync('generated.cfg', 'seen-by-deps.cfg')\"",
      },
    })
    cleanupPaths.push(provisioned.cwd)

    const generated = await readFile(join(provisioned.cwd, "generated.cfg"), "utf8")
    expect(generated).toBe("answer=42\n")
    const seenByDeps = await readFile(join(provisioned.cwd, "seen-by-deps.cfg"), "utf8")
    expect(seenByDeps).toBe("answer=42\n")
    const readme = await readFile(join(provisioned.cwd, "README.md"), "utf8")
    expect(readme).toBe("hello\n")

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("writeFiles 'append' mode appends to a tracked file and marks it skip-worktree", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        base: "main",
        slug: "with-append",
        writeFiles: [{ path: "README.md", content: "appended\n", mode: "append" }],
      },
    })
    cleanupPaths.push(provisioned.cwd)

    const content = await readFile(join(provisioned.cwd, "README.md"), "utf8")
    expect(content).toBe("hello\nappended\n")

    // Tracked and locally modified, but marked skip-worktree — must not show
    // up as a modification `git status`/`git add -A` would pick up.
    const status = await execGit(provisioned.cwd, ["status", "--porcelain", "README.md"])
    expect(status.stdout.trim()).toBe("")
    const lsFiles = await execGit(provisioned.cwd, ["ls-files", "-v", "README.md"])
    expect(lsFiles.stdout.trim().charAt(0)).toBe("S")

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd },
    })
  })

  it("clones cloneGlobs entries from the host repo into the worktree, before depsCmd, never as a symlink", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    await mkdir(join(repoRoot, "node_modules", "dep"), { recursive: true })
    await writeFile(join(repoRoot, "node_modules", "dep", "index.js"), "module.exports = 1\n")
    await writeFile(join(repoRoot, ".gitignore"), "node_modules\n")

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        base: "main",
        slug: "with-clone",
        cloneGlobs: ["node_modules"],
        // Proves the clone exists BEFORE depsCmd: reads the cloned file.
        depsCmd:
          "node -e \"require('fs').writeFileSync('cloned.txt', require('fs').readFileSync('node_modules/dep/index.js','utf8'))\"",
      },
    })
    cleanupPaths.push(provisioned.cwd)

    const cloneStat = await lstat(join(provisioned.cwd, "node_modules"))
    expect(cloneStat.isSymbolicLink()).toBe(false)
    const seenByDeps = await readFile(join(provisioned.cwd, "cloned.txt"), "utf8")
    expect(seenByDeps).toBe("module.exports = 1\n")

    // The clone must be independent — mutating it in the worktree never
    // touches the host repo's copy.
    await writeFile(join(provisioned.cwd, "node_modules", "dep", "index.js"), "mutated\n")
    const untouched = await readFile(join(repoRoot, "node_modules", "dep", "index.js"), "utf8")
    expect(untouched).toBe("module.exports = 1\n")

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("refuses a cloneGlobs pattern that escapes repoRoot, before touching the filesystem", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    // Fails after `git worktree add` (traversal is only checked once
    // cloneGlobs actually runs) — pin `dir` so the half-created worktree is
    // still reachable for cleanup below.
    const dir = join(await mkdtemp(join(tmpdir(), "wt-traversal-")), "wt")
    cleanupPaths.push(dirname(dir))

    await expect(
      runTool({
        tool: provisionWorktreeTool,
        candidates,
        input: { repoRoot, base: "main", slug: "traversal", dir, cloneGlobs: ["../escape"] },
      }),
    ).rejects.toThrow(/escapes the repo root|traversal/)
  })

  it("falls back to .agentproto/worktree.json's declarative depsCmd/linkPaths/cloneGlobs/copyGlobs/writeFiles, read straight off disk", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    await mkdir(join(repoRoot, "node_modules"), { recursive: true })
    await writeFile(join(repoRoot, "node_modules", "marker.js"), "cloned\n")
    await mkdir(join(repoRoot, "sibling"), { recursive: true })
    await writeFile(join(repoRoot, "sibling", "file.txt"), "linked\n")
    await mkdir(join(repoRoot, "envs"), { recursive: true })
    await writeFile(join(repoRoot, "envs", ".env.local"), "SECRET=1\n")

    await mkdir(join(repoRoot, ".agentproto"), { recursive: true })
    await writeFile(
      join(repoRoot, ".agentproto", "worktree.json"),
      JSON.stringify({
        depsCmd: "node -e \"require('fs').writeFileSync('deps-ran.txt','from-local')\"",
        linkPaths: ["sibling"],
        cloneGlobs: ["node_modules"],
        copyGlobs: ["envs/.env.local"],
        writeFiles: [{ path: "generated-{slug}.cfg", content: "slug={slug}\n" }],
      }),
    )
    // Deliberately NOT committed — proves the file is read straight off
    // disk, not from any git ref.

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "local-cfg" },
    })
    cleanupPaths.push(provisioned.cwd)

    const deps = await readFile(join(provisioned.cwd, "deps-ran.txt"), "utf8")
    expect(deps).toBe("from-local")
    const linkStat = await lstat(join(provisioned.cwd, "sibling"))
    expect(linkStat.isSymbolicLink()).toBe(true)
    const cloneStat = await lstat(join(provisioned.cwd, "node_modules"))
    expect(cloneStat.isSymbolicLink()).toBe(false)
    const copied = await readFile(join(provisioned.cwd, "envs", ".env.local"), "utf8")
    expect(copied).toBe("SECRET=1\n")
    const generated = await readFile(join(provisioned.cwd, "generated-local-cfg.cfg"), "utf8")
    expect(generated).toBe("slug=local-cfg\n")

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd, discardUntracked: true },
    })
  })

  it("precedence: an explicit tool input wins over .agentproto/worktree.json, which wins over committed agentproto.json", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({
        worktree: { depsCmd: "node -e \"require('fs').writeFileSync('from.txt','committed')\"" },
      }),
    )
    await execGit(repoRoot, ["add", "agentproto.json"])
    await execGit(repoRoot, ["commit", "-m", "declare committed depsCmd"])

    await mkdir(join(repoRoot, ".agentproto"), { recursive: true })
    await writeFile(
      join(repoRoot, ".agentproto", "worktree.json"),
      JSON.stringify({ depsCmd: "node -e \"require('fs').writeFileSync('from.txt','local')\"" }),
    )

    // Local worktree.json beats the committed default.
    const localWins = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "local-beats-committed" },
    })
    cleanupPaths.push(localWins.cwd)
    expect(await readFile(join(localWins.cwd, "from.txt"), "utf8")).toBe("local")
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: localWins.cwd, discardUntracked: true },
    })

    // An explicit tool input beats both declarative defaults.
    const inputWins = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        base: "main",
        slug: "input-beats-both",
        depsCmd: "node -e \"require('fs').writeFileSync('from.txt','explicit')\"",
      },
    })
    cleanupPaths.push(inputWins.cwd)
    expect(await readFile(join(inputWins.cwd, "from.txt"), "utf8")).toBe("explicit")
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: inputWins.cwd, discardUntracked: true },
    })
  })

  it("runSetup: false also skips the .agentproto/worktree.json fallback", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    await mkdir(join(repoRoot, ".agentproto"), { recursive: true })
    await writeFile(
      join(repoRoot, ".agentproto", "worktree.json"),
      JSON.stringify({ depsCmd: "node -e \"require('fs').writeFileSync('deps-ran.txt','x')\"" }),
    )

    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: { repoRoot, base: "main", slug: "no-setup-skips-local", runSetup: false },
    })
    cleanupPaths.push(provisioned.cwd)
    await expect(access(join(provisioned.cwd, "deps-ran.txt"))).rejects.toThrow()

    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: provisioned.cwd },
    })
  })

  it("archives a real linked git worktree — dir removed, branch deleted, worktree list clean", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)

    const wtDir = join(repoRoot, "_worktrees", "archive-test")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/archive-test"])

    const resolved = await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: wtDir, branch: "wt/archive-test", deleteBranch: true },
    })
    expect(resolved).toEqual({ removed: true })

    // Worktree directory is gone.
    await expect(rm(wtDir)).rejects.toThrow()

    // Branch was deleted.
    const branches = await execGit(repoRoot, ["branch", "--list", "wt/archive-test"])
    expect(branches.stdout.trim()).toBe("")

    // git worktree list no longer knows about it.
    const wtList = await execArgv("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot)
    expect(wtList.stdout).not.toContain("archive-test")
  })
})

describe("worktree.cleanup — discard-flag guard (the safety flip)", () => {
  const cleanupPaths: string[] = []
  afterEach(async () => {
    while (cleanupPaths.length) {
      const p = cleanupPaths.pop()!
      await rm(p, { recursive: true, force: true })
    }
  })

  it("refuses by default when the worktree has an untracked file", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const wtDir = join(repoRoot, "_worktrees", "untracked-dirty")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/untracked-dirty"])
    cleanupPaths.push(wtDir)
    await writeFile(join(wtDir, "scratch.txt"), "stray output\n")

    await expect(
      runTool({ tool: cleanupWorktreeTool, candidates, input: { repoRoot, cwd: wtDir } }),
    ).rejects.toThrow()

    // Refused, not removed: the worktree is still on disk and still known to git.
    const wtList = await execArgv("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot)
    expect(wtList.stdout).toContain(wtDir)
  })

  it("refuses by default when the worktree has a modified tracked file", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const wtDir = join(repoRoot, "_worktrees", "modified-dirty")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/modified-dirty"])
    cleanupPaths.push(wtDir)
    await writeFile(join(wtDir, "README.md"), "edited\n")

    let thrown: unknown
    try {
      await runTool({ tool: cleanupWorktreeTool, candidates, input: { repoRoot, cwd: wtDir } })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(WorktreeNotRemovableError)

    const wtList = await execArgv("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot)
    expect(wtList.stdout).toContain(wtDir)
  })

  it("discardUntracked alone still refuses a modified tracked file", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const wtDir = join(repoRoot, "_worktrees", "both-dirty")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/both-dirty"])
    cleanupPaths.push(wtDir)
    await writeFile(join(wtDir, "README.md"), "edited\n")
    await writeFile(join(wtDir, "scratch.txt"), "stray output\n")

    let thrown: unknown
    try {
      await runTool({
        tool: cleanupWorktreeTool,
        candidates,
        input: { repoRoot, cwd: wtDir, discardUntracked: true },
      })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(WorktreeNotRemovableError)
    expect((thrown as InstanceType<typeof WorktreeNotRemovableError>).blocked).toEqual(["modified"])

    const wtList = await execArgv("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot)
    expect(wtList.stdout).toContain(wtDir)
  })

  it("discardUntracked alone removes a worktree with only an untracked file", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const wtDir = join(repoRoot, "_worktrees", "untracked-only")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/untracked-only"])
    cleanupPaths.push(wtDir)
    await writeFile(join(wtDir, "scratch.txt"), "stray output\n")

    const result = await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: wtDir, discardUntracked: true },
    })
    expect(result).toEqual({ removed: true })

    const wtList = await execArgv("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot)
    expect(wtList.stdout).not.toContain(wtDir)
  })

  it("discardModified alone still refuses an untracked file", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const wtDir = join(repoRoot, "_worktrees", "untracked-blocks-modified")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/untracked-blocks-modified"])
    cleanupPaths.push(wtDir)
    await writeFile(join(wtDir, "scratch.txt"), "stray output\n")

    let thrown: unknown
    try {
      await runTool({
        tool: cleanupWorktreeTool,
        candidates,
        input: { repoRoot, cwd: wtDir, discardModified: true },
      })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(WorktreeNotRemovableError)
    expect((thrown as InstanceType<typeof WorktreeNotRemovableError>).blocked).toEqual(["untracked"])

    const wtList = await execArgv("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot)
    expect(wtList.stdout).toContain(wtDir)
  })

  it("discardModified alone removes a worktree with only a modified tracked file", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const wtDir = join(repoRoot, "_worktrees", "modified-only")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/modified-only"])
    cleanupPaths.push(wtDir)
    await writeFile(join(wtDir, "README.md"), "edited\n")

    const result = await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: wtDir, discardModified: true },
    })
    expect(result).toEqual({ removed: true })

    const wtList = await execArgv("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot)
    expect(wtList.stdout).not.toContain(wtDir)
  })

  it("both flags together remove a worktree dirty with both classes", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const wtDir = join(repoRoot, "_worktrees", "both-flags")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/both-flags"])
    cleanupPaths.push(wtDir)
    await writeFile(join(wtDir, "README.md"), "edited\n")
    await writeFile(join(wtDir, "scratch.txt"), "stray output\n")

    const result = await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: { repoRoot, cwd: wtDir, discardUntracked: true, discardModified: true },
    })
    expect(result).toEqual({ removed: true })

    const wtList = await execArgv("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot)
    expect(wtList.stdout).not.toContain(wtDir)
  })

  it("a clean tree removes with no flags at all (unaffected by the guard)", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    const wtDir = join(repoRoot, "_worktrees", "clean")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/clean"])
    cleanupPaths.push(wtDir)

    const result = await runTool({ tool: cleanupWorktreeTool, candidates, input: { repoRoot, cwd: wtDir } })
    expect(result).toEqual({ removed: true })
  })

  it("gitignored files never block removal, with or without flags", async () => {
    const repoRoot = await makeTempRepo()
    cleanupPaths.push(repoRoot)
    await writeFile(join(repoRoot, ".gitignore"), "node_modules\n")
    await execGit(repoRoot, ["add", ".gitignore"])
    await execGit(repoRoot, ["commit", "-m", "gitignore"])
    const wtDir = join(repoRoot, "_worktrees", "gitignored-only")
    await execGit(repoRoot, ["worktree", "add", wtDir, "-b", "wt/gitignored-only"])
    cleanupPaths.push(wtDir)
    await mkdir(join(wtDir, "node_modules"), { recursive: true })
    await writeFile(join(wtDir, "node_modules", "dep.js"), "module.exports = 1\n")

    const result = await runTool({ tool: cleanupWorktreeTool, candidates, input: { repoRoot, cwd: wtDir } })
    expect(result).toEqual({ removed: true })
  })
})

describe("worktree.run-gate", () => {
  it("reports pass on exit 0", async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), "wt-gate-"))
    try {
      const result = await runTool({
        tool: runGateTool,
        candidates,
        input: { cwd: repoRoot, cmd: "exit 0" },
      })
      expect(result.passed).toBe(true)
      expect(result.exitCode).toBe(0)
    } finally {
      await rm(repoRoot, { recursive: true, force: true })
    }
  })

  it("reports fail on non-zero exit, capturing stderr", async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), "wt-gate-"))
    try {
      const result = await runTool({
        tool: runGateTool,
        candidates,
        input: { cwd: repoRoot, cmd: "echo boom 1>&2; exit 1" },
      })
      expect(result.passed).toBe(false)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain("boom")
    } finally {
      await rm(repoRoot, { recursive: true, force: true })
    }
  })
})
