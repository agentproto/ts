import { generateKeyPairSync } from "node:crypto"
import { expect, test, vi } from "vitest"
import { createGithubAppClient } from "./app-client.js"
import { githubGrantPermissions } from "./grants.js"

const profile = { ref: "app", appId: 12, installationId: 34, owner: "example", enabled: true }
const repository = { id: 56, full_name: "example/project" }
const token = "synthetic.opaque.tok"
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()

function fixture() {
  const fetch = vi.fn<typeof globalThis.fetch>()
  const client = createGithubAppClient({
    profile: async (ref) => ref === profile.ref ? profile : undefined,
    privateKey: async () => pem,
    fetch,
  })
  return { client, fetch }
}

test("requests one numeric repository with exact permissions and revokes the opaque token", async () => {
  const { client, fetch } = fixture()
  fetch
    .mockResolvedValueOnce(Response.json({
      id: 34, app_id: 12, account: { login: "example" }, suspended_at: null,
    }))
    .mockResolvedValueOnce(Response.json({
      token, permissions: githubGrantPermissions, repositories: [repository],
      expires_at: "2030-07-01T10:00:00Z",
    }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ total_count: 1, repositories: [repository] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const minted = await client.mint("app", 56, githubGrantPermissions)
  expect(minted.token).toBe(token)
  expect(fetch.mock.calls[1]?.[0]).toBe("https://api.github.com/app/installations/34/access_tokens")
  const request = fetch.mock.calls[1]?.[1]
  expect(JSON.parse(String(request?.body))).toEqual({
    repository_ids: [56], permissions: githubGrantPermissions,
  })
  expect(request?.redirect).toBe("error")
  expect(await client.visibleRepositories(token)).toEqual([{ id: 56, name: "example/project" }])
  await client.revoke(token)
  expect(fetch.mock.calls[3]?.[1]?.method).toBe("DELETE")
})

test("rejects a wrong installation owner and ambiguous repository listings", async () => {
  const { client, fetch } = fixture()
  fetch.mockResolvedValueOnce(Response.json({
    id: 34, app_id: 12, account: { login: "different" }, suspended_at: null,
  }))
  await expect(client.mint("app", 56, githubGrantPermissions)).rejects.toMatchObject({
    code: "github_installation_mismatch",
  })
  expect(fetch).toHaveBeenCalledTimes(1)
  fetch.mockResolvedValueOnce(Response.json({ total_count: 2, repositories: [repository] }))
  expect(await client.visibleRepositories(token)).toEqual([])
})

test("does not propagate an API error containing a credential", async () => {
  const { client, fetch } = fixture()
  fetch.mockRejectedValueOnce(new Error(token))
  await expect(client.visibleRepositories(token)).rejects.toMatchObject({
    message: "The GitHub API could not be reached.",
  })
})

test("binds a grant to the selected installation even if the profile is recreated", async () => {
  const { client, fetch } = fixture()
  await expect(client.mint("app", 56, githubGrantPermissions, {
    appId: 12, installationId: 35, owner: "example",
  })).rejects.toMatchObject({ code: "github_installation_mismatch" })
  expect(fetch).not.toHaveBeenCalled()
})


test("refuses unknown or disabled profiles before any GitHub request", async () => {
  const unknown = fixture()
  await expect(unknown.client.verify("unknown")).rejects.toMatchObject({ code: "github_profile_not_found" })
  expect(unknown.fetch).not.toHaveBeenCalled()

  const fetch = vi.fn<typeof globalThis.fetch>()
  const client = createGithubAppClient({
    profile: async () => ({ ...profile, enabled: false }),
    privateKey: async () => pem,
    fetch,
  })
  await expect(client.verify("app")).rejects.toMatchObject({ code: "github_profile_disabled" })
  expect(fetch).not.toHaveBeenCalled()
})

test("refuses extra requested permissions before contacting GitHub", async () => {
  const { client, fetch } = fixture()
  const wider = { ...githubGrantPermissions, administration: "write" }
  await expect(client.mint("app", 56, wider)).rejects.toMatchObject({
    code: "github_token_scope_unverified",
  })
  expect(fetch).not.toHaveBeenCalled()
})
