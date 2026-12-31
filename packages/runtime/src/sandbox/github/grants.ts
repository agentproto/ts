import { randomUUID } from "node:crypto"
import type { SandboxEgressCredentials } from "@agentproto/sandbox"

export const githubGrantPermissions = {
  contents: "write",
  pull_requests: "write",
  metadata: "read",
} as const

const maximumGrantAge = 7 * 24 * 60 * 60_000
const renewalInterval = 40 * 60_000
const expiryMargin = 5 * 60_000

export interface GithubRepository {
  id: number
  name: string
}

export interface GithubInstallationIdentity {
  appId: number
  installationId: number
  owner: string
}

type TokenReference = { ref: string; expiresAt?: number }

export interface GithubGrant {
  id: string
  sandboxId: string
  profileRef: string
  providerSlug?: string
  installation?: GithubInstallationIdentity
  repository: GithubRepository
  approver: string
  expiresAt: number
  phase: "active" | "revocation-pending" | "revoked"
  tokenRefs: TokenReference[]
  installed: boolean
  installationAttempted?: boolean
  secretsDestroyed?: boolean
  renewAt?: number
  retryAt?: number
  revocationAttempts?: number
}

export interface GithubGrantStore {
  read(sandboxId: string): Promise<GithubGrant | undefined>
  list?(): Promise<GithubGrant[]>
  write(grant: GithubGrant): Promise<void>
  journal(event: GithubGrantEvent): Promise<void>
  lock?<T>(sandboxId: string, action: () => Promise<T>): Promise<T>
  renewalLock?<T>(sandboxId: string, action: () => Promise<T>): Promise<T>
}

type GithubGrantEvent = {
  timestamp: string
  sandboxId: string
  profileRef: string
  repository: GithubRepository
  approver: string
  expiresAt: number
  permissions: typeof githubGrantPermissions
  event: "grant" | "mint" | "renew" | "revoke" | "failure"
  result: "ok" | "pending" | "failed"
}

export interface GithubGrantIssuer {
  mint(
    profileRef: string, repositoryId: number, permissions: typeof githubGrantPermissions,
    expectedInstallation?: GithubInstallationIdentity,
  ): Promise<{
    token: string
    expiresAt: number
    permissions: Record<string, string>
    repositories: GithubRepository[]
  }>
  visibleRepositories(token: string): Promise<GithubRepository[]>
  revoke(token: string): Promise<void>
}

export interface GithubTokenVault {
  put(ref: string, token: string): Promise<void>
  get(ref: string): Promise<string | undefined>
  remove(ref: string): Promise<void>
}

export class GithubGrantError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = "GithubGrantError"
  }
}

export function matchesGithubGrantPermissions(permissions: Record<string, string>): boolean {
  const expected = Object.entries(githubGrantPermissions)
  return Object.keys(permissions).length === expected.length &&
    expected.every(([name, value]) => Object.hasOwn(permissions, name) && permissions[name] === value)
}

function oneRepository(repositories: GithubRepository[], expected: GithubRepository): boolean {
  return repositories.length === 1 && repositories[0]?.id === expected.id &&
    repositories[0].name.toLowerCase() === expected.name.toLowerCase()
}

function parisTimestamp(ms: number): string {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Paris",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    timeZoneName: "longOffset",
  }).formatToParts(ms)
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}${fields.timeZoneName?.replace("GMT", "")}`
}

export function createGithubGrantKernel(deps: {
  store: GithubGrantStore
  issuer: GithubGrantIssuer
  vault: GithubTokenVault
  provider(sandboxId: string): Promise<SandboxEgressCredentials>
  legacyAccess(sandboxId: string): Promise<boolean>
  now?: () => number
}) {
  const now = deps.now ?? Date.now
  const flights = new Map<string, Promise<void>>()
  const mutations = new Map<string, Promise<unknown>>()

  function mutate<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = (mutations.get(id) ?? Promise.resolve()).catch(() => undefined)
      .then(() => deps.store.lock ? deps.store.lock(id, action) : action())
    mutations.set(id, next)
    return next.finally(() => {
      if (mutations.get(id) === next) mutations.delete(id)
    })
  }

  function event(grant: GithubGrant, kind: GithubGrantEvent["event"], result: GithubGrantEvent["result"] = "ok") {
    return deps.store.journal({
      timestamp: parisTimestamp(now()), sandboxId: grant.sandboxId,
      profileRef: grant.profileRef, repository: grant.repository, approver: grant.approver,
      expiresAt: grant.expiresAt, permissions: githubGrantPermissions, event: kind, result,
    })
  }

  async function revokeToken(reference: TokenReference, retainedToken?: string): Promise<void> {
    if (reference.expiresAt !== undefined && reference.expiresAt <= now()) {
      await deps.vault.remove(reference.ref)
      return
    }
    const token = await deps.vault.get(reference.ref)
    if (token === undefined) throw new Error("The unexpired token could not be read.")
    if (token !== retainedToken) await deps.issuer.revoke(token)
    await deps.vault.remove(reference.ref)
  }

  async function renewOne(sandboxId: string): Promise<void> {
    const grant = await deps.store.read(sandboxId)
    if (!grant || grant.phase !== "active" || grant.expiresAt <= now() ||
      (grant.providerSlug !== undefined && grant.installation === undefined)) {
      throw new GithubGrantError("github_grant_inactive", "The GitHub grant is inactive or expired.")
    }
    if (grant.renewAt !== undefined && grant.renewAt > now()) return

    let untrackedToken: string | undefined
    let rejectionRef: TokenReference | undefined
    let retiredRefs: TokenReference[] = []
    try {
      const provider = await deps.provider(sandboxId)
      const issued = await deps.issuer.mint(grant.profileRef, grant.repository.id, githubGrantPermissions, grant.installation)
      untrackedToken = issued.token
      const tokenRef: TokenReference = {
        ref: randomUUID(),
        // Until scope is verified, use the installation token lifetime bound
        // rather than trusting expiry metadata from a rejected response.
        expiresAt: now() + 65 * 60_000,
      }
      await mutate(sandboxId, async () => {
        const current = await deps.store.read(sandboxId)
        if (!current || current.id !== grant.id) {
          throw new GithubGrantError("github_grant_inactive", "The GitHub grant is inactive or expired.")
        }
        await deps.vault.put(tokenRef.ref, issued.token)
        await deps.store.write({ ...current, tokenRefs: [...current.tokenRefs, tokenRef] })
        untrackedToken = undefined
        rejectionRef = tokenRef
        if (current.phase !== "active" || current.expiresAt <= now()) {
          throw new GithubGrantError("github_grant_inactive", "The GitHub grant is inactive or expired.")
        }
      })
      const acceptableExpiry = () => Number.isFinite(issued.expiresAt) &&
        issued.expiresAt > now() + expiryMargin && issued.expiresAt <= grant.expiresAt
      if (!acceptableExpiry() || !matchesGithubGrantPermissions(issued.permissions) ||
        !oneRepository(issued.repositories, grant.repository) ||
        !oneRepository(await deps.issuer.visibleRepositories(issued.token), grant.repository)) {
        throw new GithubGrantError("github_token_scope_unverified", "The issued token scope or expiry could not be verified.")
      }
      await mutate(sandboxId, async () => {
        const current = await deps.store.read(sandboxId)
        if (!current || current.id !== grant.id || current.phase !== "active" || current.expiresAt <= now()) {
          throw new GithubGrantError("github_grant_inactive", "The GitHub grant is inactive or expired.")
        }
        if (await deps.legacyAccess(sandboxId)) {
          throw new GithubGrantError("github_legacy_access_present", "The sandbox already has legacy GitHub access.")
        }
        if (!acceptableExpiry()) {
          throw new GithubGrantError("github_token_scope_unverified", "The issued token is too close to expiry.")
        }
        await deps.store.write({ ...current, installationAttempted: true })
        const install = current.installed ? provider.rotateGithub : provider.attachGithub
        await install.call(provider, sandboxId, grant.id, issued.token)
        retiredRefs = current.tokenRefs.filter(ref => ref.ref !== tokenRef.ref)
        await deps.store.write({
          ...current, installed: true, installationAttempted: true, retryAt: 0,
          tokenRefs: current.tokenRefs.map(ref => ref.ref === tokenRef.ref ? { ...ref, expiresAt: issued.expiresAt } : ref),
          renewAt: Math.min(now() + renewalInterval, issued.expiresAt - expiryMargin),
        })
      })
      rejectionRef = undefined
      const retired = await Promise.allSettled(retiredRefs.map(ref => revokeToken(ref, issued.token)))
      const gone = new Set(retiredRefs.filter((_, index) => retired[index]?.status === "fulfilled").map(ref => ref.ref))
      if (gone.size > 0) {
        await mutate(sandboxId, async () => {
          const current = await deps.store.read(sandboxId)
          if (current?.id === grant.id) {
            await deps.store.write({ ...current, tokenRefs: current.tokenRefs.filter(ref => !gone.has(ref.ref)) })
          }
        })
      }
      await event(grant, grant.installed ? "renew" : "mint")
    } catch (error) {
      if (untrackedToken) await deps.issuer.revoke(untrackedToken).catch(() => undefined)
      let discardedRef: string | undefined
      if (rejectionRef) {
        try {
          const rejected = await deps.vault.get(rejectionRef.ref)
          if (rejected === undefined) throw new Error("The rejected token could not be read.")
          await deps.issuer.revoke(rejected)
          await deps.vault.remove(rejectionRef.ref)
          discardedRef = rejectionRef.ref
        } catch {
          // The durable reference stays available for the next revocation attempt.
        }
      }
      await mutate(sandboxId, async () => {
        const current = await deps.store.read(sandboxId)
        if (current?.id === grant.id) {
          await deps.store.write({
            ...current,
            tokenRefs: current.tokenRefs.filter(ref => ref.ref !== discardedRef),
            ...(current.phase === "active" ? { retryAt: now() + 5 * 60_000 } : {}),
          })
        }
      })
      await event(grant, "failure", "failed")
      if (error instanceof GithubGrantError) throw error
      throw new GithubGrantError("github_grant_renewal_failed", "GitHub credential renewal failed.")
    }
  }

  function renew(sandboxId: string): Promise<void> {
    const inFlight = flights.get(sandboxId)
    if (inFlight) return inFlight
    const attempt = () => renewOne(sandboxId)
    const next = (deps.store.renewalLock ? deps.store.renewalLock(sandboxId, attempt) : attempt())
      .finally(() => flights.delete(sandboxId))
    flights.set(sandboxId, next)
    return next
  }

  async function revoke(sandboxId: string): Promise<"revoked" | "revocation-pending"> {
    const cut = await mutate(sandboxId, async () => {
      const grant = await deps.store.read(sandboxId)
      if (!grant || grant.phase !== "active") return grant
      const pending = { ...grant, phase: "revocation-pending" as const }
      await deps.store.write(pending)
      await event(pending, "revoke", "pending").catch(() => undefined)
      return pending
    })
    if (!cut || cut.phase === "revoked") return "revoked"
    await mutate(sandboxId, async () => {
      const current = await deps.store.read(sandboxId)
      if (!current || current.phase !== "revocation-pending" ||
        !current.installationAttempted || current.secretsDestroyed) return
      try {
        const provider = await deps.provider(sandboxId)
        await provider.destroyGithubSecrets(sandboxId, current.id)
        await deps.store.write({ ...current, secretsDestroyed: true })
      } catch {
        // Token revocation proceeds independently of provider availability.
      }
    })
    await flights.get(sandboxId)?.catch(() => undefined)
    const finish = () => mutate(sandboxId, async () => {
      const grant = await deps.store.read(sandboxId)
      if (!grant || grant.phase === "revoked") return "revoked"
      const revokedTokens = await Promise.allSettled(grant.tokenRefs.map(ref => revokeToken(ref)))
      const remaining = grant.tokenRefs.filter((_, index) => revokedTokens[index]?.status !== "fulfilled")
      let rulesRemoved = !grant.installationAttempted
      if (grant.installationAttempted) {
        try {
          const provider = await deps.provider(sandboxId)
          rulesRemoved = await provider.removeGithubRules(sandboxId, grant.id) === "removed"
        } catch {
          // A later wake or retry can finish removing the rules.
        }
      }
      const phase = rulesRemoved && (!grant.installationAttempted || grant.secretsDestroyed) &&
        remaining.length === 0 ? "revoked" : "revocation-pending"
      const attempts = (grant.revocationAttempts ?? 0) + 1
      const delay = 60_000 * 2 ** Math.min(attempts - 1, 6)
      await deps.store.write({ ...grant, phase, tokenRefs: remaining, retryAt: now() + delay, revocationAttempts: attempts })
      if (phase === "revoked") await event(grant, "revoke")
      else if (attempts === 1) await event(grant, "failure", "pending")
      return phase
    })
    return deps.store.renewalLock ? deps.store.renewalLock(sandboxId, finish) : finish()
  }

  return {
    async grant(request: Omit<GithubGrant, "id" | "phase" | "tokenRefs" | "installed" | "installationAttempted" | "secretsDestroyed" | "renewAt" | "retryAt" | "revocationAttempts">) {
      const age = request.expiresAt - now()
      if (!Number.isFinite(age) || age <= 0 || age > maximumGrantAge ||
        !/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_.-]{1,100}$/i.test(request.repository.name) ||
        /\/(?:\.|\.\.)$/.test(request.repository.name) ||
        !Number.isSafeInteger(request.repository.id) || request.repository.id <= 0 ||
        !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(request.profileRef) ||
        !request.approver || request.approver.length > 256 || !request.sandboxId || request.sandboxId.length > 256) {
        throw new GithubGrantError("github_grant_invalid", "The GitHub grant request is invalid.")
      }
      await mutate(request.sandboxId, async () => {
        const existing = await deps.store.read(request.sandboxId)
        if (existing && existing.phase !== "revoked") {
          throw new GithubGrantError("github_grant_exists", "This sandbox already has a GitHub grant.")
        }
        await deps.provider(request.sandboxId)
        if (await deps.legacyAccess(request.sandboxId)) {
          throw new GithubGrantError("github_legacy_access_present", "The sandbox already has legacy GitHub access.")
        }
        const grant: GithubGrant = {
          ...request, id: randomUUID(), phase: "active", tokenRefs: [], installed: false,
        }
        await deps.store.write(grant)
        await event(grant, "grant")
      })
      await renew(request.sandboxId)
    },
    renew,
    revoke,
  }
}
