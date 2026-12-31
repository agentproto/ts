import { z } from "zod"
import { createHash, randomUUID } from "node:crypto"
import { appendFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { withConfigLock } from "../../config/config-lock.js"
import type { GithubGrant, GithubGrantStore } from "./grants.js"

const tokenRef = z.union([
  z.string().min(1),
  z.object({ ref: z.string().min(1), expiresAt: z.number().finite().optional() }),
])
const grantSchema = z.object({
  id: z.string().min(1),
  sandboxId: z.string().min(1),
  profileRef: z.string().min(1),
  providerSlug: z.string().optional(),
  installation: z.object({ appId: z.number().int().positive(), installationId: z.number().int().positive(), owner: z.string().min(1) }).optional(),
  repository: z.object({ id: z.number().int().positive(), name: z.string().min(1) }),
  approver: z.string().min(1),
  expiresAt: z.number().finite(),
  phase: z.enum(["active", "revocation-pending", "revoked"]),
  tokenRefs: z.array(tokenRef),
  installed: z.boolean(),
  installationAttempted: z.boolean().optional(),
  secretsDestroyed: z.boolean().optional(),
  renewAt: z.number().finite().optional(),
  retryAt: z.number().finite().optional(),
  revocationAttempts: z.number().int().nonnegative().optional(),
})

function parseGrant(raw: string): GithubGrant {
  const grant = grantSchema.parse(JSON.parse(raw))
  const legacyDeadline = grant.expiresAt + 65 * 60_000
  return {
    id: grant.id, sandboxId: grant.sandboxId, profileRef: grant.profileRef,
    repository: grant.repository, approver: grant.approver, expiresAt: grant.expiresAt,
    phase: grant.phase, installed: grant.installed,
    tokenRefs: grant.tokenRefs.map(ref => typeof ref === "string"
      ? { ref, expiresAt: legacyDeadline }
      : { ref: ref.ref, expiresAt: ref.expiresAt ?? legacyDeadline }),
    ...(grant.providerSlug !== undefined ? { providerSlug: grant.providerSlug } : {}),
    ...(grant.installation !== undefined ? { installation: grant.installation } : {}),
    ...(grant.installationAttempted !== undefined ? { installationAttempted: grant.installationAttempted } : {}),
    ...(grant.secretsDestroyed !== undefined ? { secretsDestroyed: grant.secretsDestroyed } : {}),
    ...(grant.renewAt !== undefined ? { renewAt: grant.renewAt } : {}),
    ...(grant.retryAt !== undefined ? { retryAt: grant.retryAt } : {}),
    ...(grant.revocationAttempts !== undefined ? { revocationAttempts: grant.revocationAttempts } : {}),
  }
}

export function createGithubGrantStore(directory: string, onInvalid = () => console.warn("Skipping an unreadable sandbox GitHub grant record.")): GithubGrantStore & Required<Pick<GithubGrantStore, "list">> {
  const grantFile = (sandboxId: string) => {
    const key = createHash("sha256").update(sandboxId).digest("hex")
    return join(directory, `grant-${key}.json`)
  }
  const ensureDirectory = () => mkdir(directory, { mode: 0o700, recursive: true })

  const reported = new Set<string>()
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
        try {
          const grant = parseGrant(await readFile(join(directory, name), "utf8"))
          if (grantFile(grant.sandboxId) !== join(directory, name)) throw new Error("Grant identity mismatch.")
          grants.push(grant)
          reported.delete(name)
        } catch {
          if (!reported.has(name)) onInvalid()
          reported.add(name)
        }
      }
      return grants
    },
    async read(sandboxId) {
      try {
        const grant = parseGrant(await readFile(grantFile(sandboxId), "utf8"))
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
