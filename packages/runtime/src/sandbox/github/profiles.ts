import { createHash, createPrivateKey, randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { withConfigLock } from "../../config/config-lock.js"
import type { GithubAppProfile } from "./app-client.js"
import { GithubGrantError } from "./grants.js"

const profileRefPattern = /^[a-z0-9][a-z0-9_-]{0,62}$/i

export interface GithubProfileKeychain {
  put(ref: string, value: string): Promise<void>
  get(ref: string): Promise<string | undefined>
  remove(ref: string): Promise<void>
}

export function createGithubProfileStore(directory: string, keys: GithubProfileKeychain) {
  function filename(ref: string) {
    if (!profileRefPattern.test(ref)) {
      throw new GithubGrantError("github_profile_invalid", "The GitHub App profile reference is invalid.")
    }
    const key = createHash("sha256").update(ref).digest("hex")
    return join(directory, `${key}.json`)
  }

  async function read(ref: string): Promise<GithubAppProfile | undefined> {
    try {
      const profile: GithubAppProfile = JSON.parse(await readFile(filename(ref), "utf8"))
      if (profile.ref !== ref) throw new Error("Profile reference mismatch.")
      return profile
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
  }

  async function update(profile: GithubAppProfile) {
    const staging = join(directory, randomUUID())
    try {
      await writeFile(staging, JSON.stringify(profile), { mode: 0o600, flag: "wx", flush: true })
      await rename(staging, filename(profile.ref))
    } finally {
      await rm(staging, { force: true })
    }
  }

  return {
    read,
    async privateKey(ref: string) {
      const profile = await read(ref)
      if (!profile?.enabled) return undefined
      const encoded = await keys.get(ref)
      if (!encoded) return undefined
      return createPrivateKey({
        key: Buffer.from(encoded, "base64"), format: "der", type: "pkcs1",
      }).export({ format: "pem", type: "pkcs1" }).toString()
    },
    async connect(input: Omit<GithubAppProfile, "enabled">, pem: string) {
      const path = filename(input.ref)
      if (!Number.isSafeInteger(input.appId) || input.appId <= 0 ||
        !Number.isSafeInteger(input.installationId) || input.installationId <= 0 ||
        !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(input.owner)) {
        throw new GithubGrantError("github_profile_invalid", "The GitHub App profile is invalid.")
      }
      let encoded: string
      try {
        const key = createPrivateKey(pem)
        if (key.asymmetricKeyType !== "rsa") throw new Error("Expected an RSA key")
        encoded = key.export({ format: "der", type: "pkcs1" }).toString("base64")
      } catch {
        throw new GithubGrantError("github_app_key_invalid", "The GitHub App private key is invalid.")
      }
      const profile: GithubAppProfile = {
        ref: input.ref, owner: input.owner, appId: input.appId,
        installationId: input.installationId, enabled: false,
      }
      return withConfigLock(path, async () => {
        await mkdir(directory, { mode: 0o700, recursive: true })
        try {
          await writeFile(path, JSON.stringify(profile), { mode: 0o600, flag: "wx", flush: true })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new GithubGrantError("github_profile_exists", "The GitHub App profile already exists.")
          }
          throw error
        }
        try {
          await keys.put(profile.ref, encoded)
          const connected = { ...profile, enabled: true }
          await update(connected)
          return connected
        } catch {
          // Keep the disabled record so a failed key-store action can be retried through remove.
          throw new GithubGrantError("github_app_key_unavailable", "The GitHub App private key could not be stored.")
        }
      })
    },
    async list() {
      const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []
        throw error
      })
      const profiles = await Promise.all(files.filter(file => /^[a-f0-9]{64}\.json$/.test(file))
        .map(async (file): Promise<GithubAppProfile> => JSON.parse(await readFile(join(directory, file), "utf8"))))
      return profiles.sort((a, b) => a.ref.localeCompare(b.ref))
    },
    async remove(ref: string) {
      return withConfigLock(filename(ref), async () => {
        const profile = await read(ref)
        if (!profile) return false
        await update({ ...profile, enabled: false })
        try {
          await keys.remove(ref)
        } catch {
          throw new GithubGrantError("github_app_key_unavailable", "The GitHub App private key could not be removed.")
        }
        await rm(filename(ref), { force: true })
        return true
      })
    },
  }
}
