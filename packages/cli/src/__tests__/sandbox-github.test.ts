import { expect, test, vi } from "vitest"
import { runSandboxGithub } from "../commands/sandbox-github.js"

test("sends an explicit single-repository grant and reports a pending revocation as JSON", async () => {
  const grantGithub = vi.fn(async () => ({
    sandboxId: "box", repository: { id: 8, name: "example/project" }, status: "granted" as const,
  }))
  const revokeGithub = vi.fn(async () => ({
    sandboxId: "box", status: "revocation-pending" as const,
  }))
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  try {
    expect(await runSandboxGithub("grant-github", [
      "box", "--profile", "example", "--repo", "example/project", "--repo-id", "8", "--json",
    ], { grantGithub, revokeGithub })).toBe(0)
    expect(grantGithub).toHaveBeenCalledWith("box", "example", { id: 8, name: "example/project" })
    expect(await runSandboxGithub("revoke-github", ["box", "--json"], { grantGithub, revokeGithub })).toBe(1)
    expect(JSON.parse(String(log.mock.lastCall?.[0]))).toEqual({
      ok: true, sandboxId: "box", status: "revocation-pending",
    })
  } finally {
    log.mockRestore()
  }
})
