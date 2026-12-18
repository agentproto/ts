/**
 * The box workspace allowlist seed: when a workspace clone carries the
 * versioned canonical `allowed-commands.repo.json`, the workspace setup
 * writes the equivalent list to `<home>/<workspaceSlug>/.agentproto/`
 * only when that target does not already exist, validates the canonical
 * first, and installs the file with mode 0600.
 * Hermetic: the step is inspected as a command string and executed in a
 * temp dir.
 */

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect } from "vitest"

import {
  CANONICAL_REPO_FILENAME,
  allowedCommandsSeedStep,
  planSandboxWorkspace,
  type SandboxWorkspaceRequest,
} from "../workspace-remote.js"

const request: SandboxWorkspaceRequest = {
  workspaceSlug: "agentproto",
  remote: { url: "https://github.com/acme/agentproto.git" },
  homeDir: "/home/user",
  mintSlug: () => "minted01",
}

const CANONICAL_BODY = JSON.stringify(
  { version: 1, commands: ["git", "test"], terminalGate: "all" },
  null,
  2,
) + "\n"

async function makeDir() {
  return mkdtemp(join(tmpdir(), "allowed-commands-seed-"))
}

async function write(dir: string, rel: string, content: string) {
  const path = join(dir, rel)
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(path, content)
}

function runStep(command: string) {
  // The invalid-canonical case intentionally exits non-zero (the
  // validation fails and the seed is skipped).
  spawnSync("bash", ["-c", command], { encoding: "utf8" })
}

describe("allowedCommandsSeedStep", () => {
  it("copies the canonical into the workspace allowlist, mode 0600, when the target is absent", async () => {
    const dir = await makeDir()
    await write(dir, CANONICAL_REPO_FILENAME, CANONICAL_BODY)
    const step = allowedCommandsSeedStep(dir)
    expect(step.label).toBe("allowed-commands-seed")
    expect(step.command).toContain(`[ -f '${join(dir, CANONICAL_REPO_FILENAME)}' ]`)
    expect(step.command).toContain(`[ ! -e '${join(dir, ".agentproto/allowed-commands.json")}' ]`)
    expect(step.command).toContain("chmod 600")
    runStep(step.command)
    const target = join(dir, ".agentproto", "allowed-commands.json")
    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target, "utf8")).toBe(CANONICAL_BODY)
    expect(statSync(target).mode & 0o777).toBe(0o600)
  })

  it("leaves an existing allowlist untouched, even a narrower one", async () => {
    const dir = await makeDir()
    await write(dir, CANONICAL_REPO_FILENAME, CANONICAL_BODY)
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "allowed-commands.json"), '{"version":1,"commands":["git"]}')
    const step = allowedCommandsSeedStep(dir)
    runStep(step.command)
    expect(readFileSync(join(dir, ".agentproto", "allowed-commands.json"), "utf8")).toBe('{"version":1,"commands":["git"]}')
  })

  it("seeds nothing when the canonical is invalid", async () => {
    const dir = await makeDir()
    await write(dir, CANONICAL_REPO_FILENAME, "not json")
    const step = allowedCommandsSeedStep(dir)
    runStep(step.command)
    expect(existsSync(join(dir, ".agentproto", "allowed-commands.json"))).toBe(false)
  })

  it("seeds nothing when the canonical is absent", async () => {
    const dir = await makeDir()
    const step = allowedCommandsSeedStep(dir)
    runStep(step.command)
    expect(existsSync(join(dir, ".agentproto", "allowed-commands.json"))).toBe(false)
  })
})

describe("planSandboxWorkspace", () => {
  it("plans the seed step after the clone, targeting the workspace base dir", () => {
    const plan = planSandboxWorkspace(request)
    const labels = plan.steps.map(s => s.label)
    expect(labels.indexOf("allowed-commands-seed")).toBeGreaterThan(labels.indexOf("git-clone"))
    const step = plan.steps.find(s => s.label === "allowed-commands-seed")
    expect(step?.command).toContain("'/home/user/agentproto/allowed-commands.repo.json'")
    expect(step?.command).toContain("'/home/user/agentproto/.agentproto/allowed-commands.json'")
  })
})
