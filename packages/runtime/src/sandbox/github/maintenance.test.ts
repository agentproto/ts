import { expect, test, vi } from "vitest"
import type { GithubGrant } from "./grants.js"
import { maintainGithubGrants } from "./maintenance.js"

function grant(sandboxId: string, updates: Partial<GithubGrant> = {}): GithubGrant {
  return {
    id: sandboxId, sandboxId, profileRef: "app", repository: { id: 5, name: "example/project" },
    approver: "operator", phase: "active", installed: true, expiresAt: 500,
    tokenRefs: [{ ref: "handle" }], ...updates,
  }
}

test("cuts expired grants and retries revocation before renewing other sandboxes", async () => {
  const calls: string[] = []
  const renew = vi.fn(async (id: string) => { calls.push(`renew ${id}`) })
  const revoke = vi.fn(async (id: string) => { calls.push(`revoke ${id}`) })
  await maintainGithubGrants({ list: async () => [
    grant("due", { renewAt: 90 }),
    grant("expired", { expiresAt: 50, retryAt: 1000 }),
    grant("paused", { phase: "revocation-pending" }),
    grant("young", { renewAt: 101 }),
    grant("revoked", { phase: "revoked" }),
    grant("retry-later", { retryAt: 101 }),
  ] }, { renew, revoke }, 100)
  expect(calls).toEqual(["revoke paused", "revoke expired", "renew due"])
})
