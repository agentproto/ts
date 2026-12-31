import { expect, test, vi } from "vitest"
import { grantsBlockLegacyAccess, hasLegacyGithubEnv, inspectLegacyGithubAccess } from "./legacy.js"

test("recognizes the legacy token and Git config environment keys", () => {
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "AGENTPROTO_GIT_TOKEN", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0"]) {
    expect(hasLegacyGithubEnv({ [key]: "synthetic" })).toBe(true)
  }
  expect(hasLegacyGithubEnv({ GH_DEBUG: "api", PATH: "/bin" })).toBe(false)
})

test("uses a presence-only probe and refuses an unverifiable result", async () => {
  const exec = vi.fn(async () => ({
    exitCode: 10, stdout: "", stderr: "", durationMs: 1,
  }))
  expect(await inspectLegacyGithubAccess(exec, "/home/user/repo")).toBe(true)
  expect(exec).toHaveBeenCalledWith(expect.objectContaining({
    cwd: "/home/user/repo", command: expect.stringContaining(">/dev/null 2>&1"),
  }))
  exec.mockResolvedValueOnce({ exitCode: 11, stdout: "synthetic-token", stderr: "", durationMs: 1 })
  await expect(inspectLegacyGithubAccess(exec)).rejects.toThrow(
    "The sandbox could not be checked for legacy GitHub credentials.",
  )
})


test("blocks legacy access for active and pending grants until revocation is confirmed", () => {
  expect(grantsBlockLegacyAccess({ phase: "active" })).toBe(true)
  expect(grantsBlockLegacyAccess({ phase: "revocation-pending" })).toBe(true)
  expect(grantsBlockLegacyAccess({ phase: "revoked" })).toBe(false)
  expect(grantsBlockLegacyAccess(undefined)).toBe(false)
})
