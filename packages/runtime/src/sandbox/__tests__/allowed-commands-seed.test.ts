/**
 * The box workspace allowlist seed: when a workspace clone carries the
 * versioned canonical `allowed-commands.repo.json`, the workspace setup
 * writes the equivalent list to `<home>/<workspaceSlug>/.agentproto/`.
 * Hermetic: the step is inspected as a command string, like the rest of
 * `planSandboxWorkspace`.
 */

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

describe("allowedCommandsSeedStep", () => {
  it("copies the canonical into the workspace allowlist, guarded by its existence", () => {
    const step = allowedCommandsSeedStep("/home/user/agentproto")
    expect(step.label).toBe("allowed-commands-seed")
    expect(step.command).toContain(
      `[ -f '/home/user/agentproto/${CANONICAL_REPO_FILENAME}' ]`,
    )
    expect(step.command).toContain(
      `cp '/home/user/agentproto/${CANONICAL_REPO_FILENAME}' '/home/user/agentproto/.agentproto/allowed-commands.json'`,
    )
    expect(step.command).toContain("mkdir -p '/home/user/agentproto/.agentproto'")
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
