import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { createGithubProfileStore } from "./profiles.js"

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString()
const profile = { ref: "example", appId: 123, installationId: 456, owner: "example" }

test("stores metadata separately from the private key and refuses escaped profile names", async () => {
  const directory = await mkdtemp(join(tmpdir(), "github-profiles-"))
  try {
    const secrets = new Map<string, string>()
    const profiles = createGithubProfileStore(directory, {
      put: async (ref, value) => { secrets.set(ref, value) },
      get: async (ref) => secrets.get(ref),
      remove: async (ref) => { secrets.delete(ref) },
    })
    await expect(profiles.connect({ ...profile, ref: "../example" }, pem))
      .rejects.toMatchObject({ code: "github_profile_invalid" })
    expect(await profiles.connect(profile, pem)).toEqual({ ...profile, enabled: true })
    expect(await profiles.privateKey(profile.ref)).toBe(pem)
    expect(await profiles.list()).toEqual([{ ...profile, enabled: true }])
    const file = (await readdir(directory)).find(name => name.endsWith(".json"))
    const path = join(directory, file!)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...profile, enabled: true })
    await expect(profiles.connect(profile, pem)).rejects.toMatchObject({ code: "github_profile_exists" })
    expect(await profiles.remove(profile.ref)).toBe(true)
    expect(await profiles.list()).toEqual([])
    expect(secrets.size).toBe(0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("verifies the stored profile through the composed host client", async () => {
  const { createHostGithubProfiles } = await import("./host-profiles.js")
  const directory = await mkdtemp(join(tmpdir(), "github-host-profiles-"))
  try {
    const secrets = new Map<string, string>()
    const profiles = createHostGithubProfiles({
      directory,
      keys: {
        put: async (ref, value) => { secrets.set(ref, value) },
        get: async ref => secrets.get(ref),
        remove: async ref => { secrets.delete(ref) },
      },
      fetch: async (url, opts) => {
        expect(String(url)).toBe("https://api.github.com/app/installations/456")
        expect(new Headers(opts?.headers).get("Authorization")).toMatch(/^Bearer /)
        return Response.json({ id: 456, app_id: 123, account: { login: "example" }, suspended_at: null })
      },
    })
    await profiles.connect(profile, pem)
    expect(await profiles.verify(profile.ref)).toEqual({ ...profile, enabled: true })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
