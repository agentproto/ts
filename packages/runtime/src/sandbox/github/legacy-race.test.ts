import { mkdtemp, rm } from "node:fs/promises"
import { deferred } from "../../__tests__/helpers/deferred.js"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { readSandboxLedger, recordSandboxBoot } from "../ledger.js"
import { createGithubGrantStore } from "./grant-store.js"
import { createGithubGrantKernel, githubGrantPermissions } from "./grants.js"
import { reserveLegacyGithubWorkspace } from "./legacy.js"

const sandboxId = "test-sandbox"
const repository = { id: 42, name: "example/project" }
const now = Date.parse("2030-07-01T10:00:00Z")
const request = {
  sandboxId, profileRef: "example-app", repository,
  approver: "operator", expiresAt: now + 24 * 60 * 60_000,
}
let directory: string

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "github-legacy-race-")) })
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

function fixture() {
  const ledger = join(directory, "sandboxes.json")
  const grants = join(directory, "grants")
  recordSandboxBoot({ sandboxId, state: "booted", provider: "fake", path: ledger })
  const store = createGithubGrantStore(grants)
  const legacyStore = createGithubGrantStore(grants)
  const legacyAccess = vi.fn(async () => readSandboxLedger(ledger)
    .some(entry => entry.sandboxId === sandboxId && entry.gitTokenWorkspace !== undefined))
  const mint = vi.fn(async () => ({
    token: "synthetic.app.token", expiresAt: now + 60 * 60_000,
    permissions: githubGrantPermissions, repositories: [repository],
  }))
  const attachGithub = vi.fn(async () => {})
  const vault = new Map<string, string>()
  const kernel = createGithubGrantKernel({
    store, legacyAccess, now: () => now,
    issuer: { mint, visibleRepositories: async () => [repository], revoke: async () => {} },
    vault: {
      put: async (ref, token) => { vault.set(ref, token) },
      get: async ref => vault.get(ref),
      remove: async ref => { vault.delete(ref) },
    },
    provider: async () => ({
      attachGithub, rotateGithub: async () => {}, destroyGithubSecrets: async () => {},
      removeGithubRules: async () => "removed",
      processEnvironment: async () => ({}), assertForkAllowed: async () => {},
    }),
  })
  const connectWithToken = vi.fn(async (_token: string) => {})
  async function launchLegacy() {
    const allowed = await reserveLegacyGithubWorkspace(legacyStore, sandboxId, "workspace", ledger)
    if (allowed) await connectWithToken("synthetic.legacy.token")
    return allowed
  }
  return { kernel, store, legacyAccess, mint, attachGithub, connectWithToken, launchLegacy }
}

test("a legacy launch starting during approval cannot hand its token to the sandbox", async () => {
  const { kernel, legacyAccess, attachGithub, connectWithToken, launchLegacy } = fixture()
  const inspecting = deferred<void>()
  const allowInspection = deferred<boolean>()
  legacyAccess.mockImplementationOnce(() => {
    inspecting.resolve()
    return allowInspection.promise
  })
  const grant = kernel.grant(request)
  await inspecting.promise
  const launch = launchLegacy()
  allowInspection.resolve(false)
  await expect(launch).resolves.toBe(false)
  await grant
  expect(attachGithub).toHaveBeenCalledOnce()
  expect(connectWithToken).not.toHaveBeenCalled()
})

test("approval during a legacy provider launch cannot mint a token", async () => {
  const { kernel, store, mint, attachGithub, connectWithToken, launchLegacy } = fixture()
  const connecting = deferred<void>()
  const finishConnect = deferred<void>()
  connectWithToken.mockImplementationOnce(async () => {
    connecting.resolve()
    await finishConnect.promise
  })
  const launch = launchLegacy()
  await connecting.promise
  try {
    await expect(kernel.grant(request)).rejects.toMatchObject({ code: "github_legacy_access_present" })
    expect(mint).not.toHaveBeenCalled()
    expect(attachGithub).not.toHaveBeenCalled()
    expect(await store.read(sandboxId)).toBeUndefined()
  } finally {
    finishConnect.resolve()
    await expect(launch).resolves.toBe(true)
  }
})

test("does not allow a legacy launch when its reservation cannot be recorded", async () => {
  const store = createGithubGrantStore(join(directory, "grants"))
  await expect(reserveLegacyGithubWorkspace(store, sandboxId, "workspace", join(directory, "missing.json")))
    .resolves.toBe(false)
})
