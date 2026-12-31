import { createHash, randomUUID } from "node:crypto"
import { appendFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { withConfigLock } from "../../config/config-lock.js"
import type { GithubGrant, GithubGrantStore } from "./grants.js"

export function createGithubGrantStore(directory: string): GithubGrantStore & Required<Pick<GithubGrantStore, "list">> {
  const grantFile = (sandboxId: string) => {
    const key = createHash("sha256").update(sandboxId).digest("hex")
    return join(directory, `grant-${key}.json`)
  }
  const ensureDirectory = () => mkdir(directory, { mode: 0o700, recursive: true })

  return {
    lock: (id, action) => withConfigLock(grantFile(id), action, { waitMs: 30_000 }),
    renewalLock: (id, action) => withConfigLock(`${grantFile(id)}.renewal`, action, { waitMs: 60_000 }),
    async list() {
      const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []
        throw error
      })
      const grants: GithubGrant[] = []
      for (const name of entries) {
        if (!/^grant-[a-f0-9]{64}\.json$/.test(name)) continue
        const grant: GithubGrant = JSON.parse(await readFile(join(directory, name), "utf8"))
        if (grantFile(grant.sandboxId) !== join(directory, name)) {
          throw new Error("Sandbox GitHub grant identity mismatch.")
        }
        grants.push(grant)
      }
      return grants
    },
    async read(sandboxId) {
      try {
        const grant: GithubGrant = JSON.parse(await readFile(grantFile(sandboxId), "utf8"))
        if (grant.sandboxId !== sandboxId) throw new Error("Sandbox GitHub grant identity mismatch.")
        return grant
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
        throw error
      }
    },
    async write(grant) {
      await ensureDirectory()
      const staging = join(directory, randomUUID())
      try {
        await writeFile(staging, JSON.stringify(grant), { mode: 0o600, flag: "wx", flush: true })
        await rename(staging, grantFile(grant.sandboxId))
        const dir = await open(directory, "r")
        try {
          await dir.sync()
        } finally {
          await dir.close()
        }
      } finally {
        await rm(staging, { force: true })
      }
    },
    async journal(event) {
      await ensureDirectory()
      await appendFile(join(directory, "events.jsonl"), JSON.stringify(event) + "\n", {
        mode: 0o600, flush: true,
      })
    },
  }
}
