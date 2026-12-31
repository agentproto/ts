import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createGithubGrantStore } from "./grant-store.js"
import { createGithubGrantKernel, githubGrantPermissions } from "./grants.js"

const repository = { id: 42, name: "example/project" }
const testToken = "synthetic.sentinel.token"
const startTime = Date.parse("2030-07-01T10:00:00Z")
const request = {
  sandboxId: "box", profileRef: "example-app", repository,
  approver: "operator", expiresAt: startTime + 24 * 60 * 60_000,
}

let directory: string

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "github-grants-")) })
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

function fixture() {
  let now = startTime
  const tokens = new Map<string, string>()
  const provider = {
    attachGithub: vi.fn(async () => {}),
    rotateGithub: vi.fn(async () => {}),
    destroyGithubSecrets: vi.fn(async () => {}),
    removeGithubRules: vi.fn(async (): Promise<"removed" | "pending-removal"> => "removed"),
    processEnvironment: vi.fn(async () => ({})),
    assertForkAllowed: vi.fn(async () => {}),
  }
  const issued = {
    token: testToken, expiresAt: now + 60 * 60_000,
    permissions: githubGrantPermissions, repositories: [repository],
  }
  const issuer = {
    mint: vi.fn(async () => issued),
    visibleRepositories: vi.fn(async () => [repository]),
    revoke: vi.fn(async (_token: string) => {}),
  }
  const store = createGithubGrantStore(directory)
  const legacyAccess = vi.fn(async () => false)
  const deps = {
    store, issuer, provider: async () => provider,
    legacyAccess, now: () => now,
    vault: {
      put: async (id: string, token: string) => { tokens.set(id, token) },
      get: async (id: string) => tokens.get(id),
      remove: async (id: string) => { tokens.delete(id) },
    },
  }
  const kernel = createGithubGrantKernel(deps)
  return { kernel, deps, provider, issuer, issued, store, legacyAccess, advance: (ms: number) => { now += ms } }
}

test("revokes a wider token before provider exposure and keeps the journal free of credentials", async () => {
  const { kernel, issuer, issued, provider } = fixture()
  issuer.mint.mockResolvedValue({
    ...issued, permissions: { ...githubGrantPermissions, administration: "write" } as typeof githubGrantPermissions,
  })
  await expect(kernel.grant(request)).rejects.toMatchObject({ code: "github_token_scope_unverified" })
  expect(issuer.revoke).toHaveBeenCalledWith(testToken)
  expect(provider.attachGithub).not.toHaveBeenCalled()
  const journal = await readFile(join(directory, "events.jsonl"), "utf8")
  expect(journal).toContain("2030-07-01T12:00:00+02:00")
  expect(journal).not.toContain(testToken)
})

test("rejects legacy access and verifies the repository visible to the token", async () => {
  const { kernel, issuer, provider, legacyAccess } = fixture()
  legacyAccess.mockResolvedValueOnce(true)
  await expect(kernel.grant(request)).rejects.toMatchObject({ code: "github_legacy_access_present" })
  expect(issuer.mint).not.toHaveBeenCalled()
  issuer.visibleRepositories.mockResolvedValueOnce([{ ...repository, id: 43 }])
  await expect(kernel.grant(request)).rejects.toMatchObject({ code: "github_token_scope_unverified" })
  expect(provider.attachGithub).not.toHaveBeenCalled()
})

test("records a revocation cut before a concurrent renewal can install a token", async () => {
  const { kernel, issuer, issued, provider, store, advance } = fixture()
  await kernel.grant(request)
  advance(46 * 60_000)
  let finishMint!: (value: typeof issued) => void
  let started!: () => void
  const startedMint = new Promise<void>(resolve => { started = resolve })
  issuer.mint.mockImplementationOnce(() => {
    started()
    return new Promise(resolve => { finishMint = resolve })
  })
  const renewal = kernel.renew(request.sandboxId)
  const renewalResult = expect(renewal).rejects.toMatchObject({ code: "github_grant_inactive" })
  await startedMint
  const revocation = kernel.revoke(request.sandboxId)
  await vi.waitFor(async () => expect((await store.read(request.sandboxId))?.phase).toBe("revocation-pending"))
  await vi.waitFor(() => expect(provider.destroyGithubSecrets).toHaveBeenCalledTimes(1))
  finishMint({ ...issued, expiresAt: issued.expiresAt + 60 * 60_000 })
  await renewalResult
  await expect(revocation).resolves.toBe("revoked")
  expect(provider.rotateGithub).not.toHaveBeenCalled()
})

test("retries provider and issuer revocation independently after restart", async () => {
  const { kernel, deps, issuer, provider } = fixture()
  await kernel.grant(request)
  provider.destroyGithubSecrets.mockRejectedValueOnce(new Error(`${testToken} \${e2b.secrets.v2.synthetic}`))
  issuer.revoke.mockRejectedValueOnce(new Error(testToken))
  expect(await kernel.revoke(request.sandboxId)).toBe("revocation-pending")
  expect(issuer.revoke).toHaveBeenCalledTimes(1)
  provider.removeGithubRules.mockResolvedValueOnce("pending-removal")
  const restarted = createGithubGrantKernel(deps)
  expect(await restarted.revoke(request.sandboxId)).toBe("revocation-pending")
  expect(await restarted.revoke(request.sandboxId)).toBe("revoked")
  expect(issuer.revoke).toHaveBeenCalledTimes(2)
  const journal = await readFile(join(directory, "events.jsonl"), "utf8")
  const rows = journal.trim().split("\n").map(line => JSON.parse(line))
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: "grant", result: "ok", approver: "operator", repository }),
    expect.objectContaining({ event: "mint", result: "ok", permissions: githubGrantPermissions }),
    expect.objectContaining({ event: "revoke", result: "pending" }),
    expect.objectContaining({ event: "failure", result: "pending" }),
    expect.objectContaining({ event: "revoke", result: "ok" }),
  ]))
  expect(journal).not.toContain(testToken)
  expect(journal).not.toContain("e2b.secrets.v2.")
})

test("isolates grants by sandbox and refuses a token that outlives approval", async () => {
  const { kernel, issuer, provider, issued, store, advance } = fixture()
  await kernel.grant(request)
  await kernel.grant({ ...request, sandboxId: "other" })
  const first = await store.read("box")
  const second = await store.read("other")
  expect(first?.id).not.toBe(second?.id)
  await kernel.revoke("box")
  expect((await store.read("other"))?.phase).toBe("active")
  advance(46 * 60_000)
  issuer.mint.mockResolvedValueOnce({ ...issued, expiresAt: request.expiresAt + 1 })
  await expect(kernel.renew("other")).rejects.toMatchObject({ code: "github_token_scope_unverified" })
  expect(provider.rotateGithub).not.toHaveBeenCalled()
})

test("refuses providers without egress credentials before minting", async () => {
  const { deps, issuer } = fixture()
  const unsupported = createGithubGrantKernel({
    ...deps, provider: async () => { throw Object.assign(new Error("Unsupported"), {
      code: "sandbox_egress_credential_unsupported",
    }) },
  })
  await expect(unsupported.grant(request)).rejects.toMatchObject({ code: "sandbox_egress_credential_unsupported" })
  expect(issuer.mint).not.toHaveBeenCalled()
})


test("refuses a second repository for a sandbox and coalesces due renewals", async () => {
  const { kernel, issuer, issued, advance } = fixture()
  await kernel.grant(request)
  await expect(kernel.grant({
    ...request, repository: { id: 99, name: "another/project" },
  })).rejects.toMatchObject({ code: "github_grant_exists" })
  advance(46 * 60_000)
  issuer.mint.mockResolvedValueOnce({ ...issued, expiresAt: issued.expiresAt + 60 * 60_000 })
  const a = kernel.renew(request.sandboxId)
  const b = kernel.renew(request.sandboxId)
  expect(a).toBe(b)
  await Promise.all([a, b])
  expect(issuer.mint).toHaveBeenCalledTimes(2)
})

test("revokes a rejected token despite an already expired timestamp in the mint response", async () => {
  const { kernel, issuer, issued, provider } = fixture()
  issuer.mint.mockResolvedValueOnce({ ...issued, expiresAt: startTime - 1000 })
  await expect(kernel.grant(request)).rejects.toMatchObject({ code: "github_token_scope_unverified" })
  expect(issuer.revoke).toHaveBeenCalledWith(testToken)
  expect(provider.attachGithub).not.toHaveBeenCalled()
})

test("rechecks expiry after verifying repository visibility", async () => {
  const { kernel, issuer, provider, advance } = fixture()
  issuer.visibleRepositories.mockImplementationOnce(async () => {
    advance(58 * 60_000)
    return [repository]
  })
  await expect(kernel.grant(request)).rejects.toMatchObject({ code: "github_token_scope_unverified" })
  expect(issuer.revoke).toHaveBeenCalledWith(testToken)
  expect(provider.attachGithub).not.toHaveBeenCalled()
})
