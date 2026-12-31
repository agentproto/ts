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

export interface GithubGrant {
  id: string
  sandboxId: string
  profileRef: string
  providerSlug?: string
  repository: GithubRepository
  approver: string
  expiresAt: number
  phase: "active" | "revocation-pending" | "revoked"
  tokenRefs: string[]
  installed: boolean
  installationAttempted?: boolean
  renewAt?: number
  retryAt?: number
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
}

export interface GithubGrantIssuer {
  mint(profileRef: string, repositoryId: number, permissions: typeof githubGrantPermissions): Promise<{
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

function samePermissions(permissions: Record<string, string>): boolean {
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

  function event(grant: GithubGrant, kind: GithubGrantEvent["event"]) {
    return deps.store.journal({
      timestamp: parisTimestamp(now()), sandboxId: grant.sandboxId,
      profileRef: grant.profileRef, repository: grant.repository, approver: grant.approver,
      expiresAt: grant.expiresAt, permissions: githubGrantPermissions, event: kind,
    })
  }

  async function revokeToken(ref: string): Promise<void> {
    const token = await deps.vault.get(ref)
    if (token) await deps.issuer.revoke(token)
    await deps.vault.remove(ref)
  }

  async function renewOne(sandboxId: string): Promise<void> {
    const grant = await deps.store.read(sandboxId)
    if (!grant || grant.phase !== "active" || grant.expiresAt <= now()) {
      throw new GithubGrantError("github_grant_inactive", "The GitHub grant is inactive or expired.")
    }
    if (grant.renewAt !== undefined && grant.renewAt > now()) return

    let untrackedToken: string | undefined
    let rejectionRef: string | undefined
    let retiredRefs: string[] = []
    try {
      const provider = await deps.provider(sandboxId)
      const issued = await deps.issuer.mint(grant.profileRef, grant.repository.id, githubGrantPermissions)
      untrackedToken = issued.token
      const tokenRef = randomUUID()
      await mutate(sandboxId, async () => {
        const current = await deps.store.read(sandboxId)
        if (!current || current.id !== grant.id) {
          throw new GithubGrantError("github_grant_inactive", "The GitHub grant is inactive or expired.")
        }
        await deps.store.write({ ...current, tokenRefs: [...current.tokenRefs, tokenRef] })
        await deps.vault.put(tokenRef, issued.token)
        untrackedToken = undefined
        rejectionRef = tokenRef
      })
      if (!Number.isFinite(issued.expiresAt) || issued.expiresAt <= now() + expiryMargin ||
        issued.expiresAt > grant.expiresAt ||
        !samePermissions(issued.permissions) ||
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
        await deps.store.write({ ...current, installationAttempted: true })
        const install = current.installed ? provider.rotateGithub : provider.attachGithub
        await install.call(provider, sandboxId, grant.id, issued.token)
        retiredRefs = current.tokenRefs.filter(ref => ref !== tokenRef)
        await deps.store.write({
          ...current, installed: true, installationAttempted: true, retryAt: 0,
          renewAt: Math.min(now() + renewalInterval, issued.expiresAt - expiryMargin),
        })
      })
      rejectionRef = undefined
      const retired = await Promise.allSettled(retiredRefs.map(revokeToken))
      const gone = new Set(retiredRefs.filter((_, index) => retired[index]?.status === "fulfilled"))
      if (gone.size > 0) {
        await mutate(sandboxId, async () => {
          const current = await deps.store.read(sandboxId)
          if (current?.id === grant.id) {
            await deps.store.write({ ...current, tokenRefs: current.tokenRefs.filter(ref => !gone.has(ref)) })
          }
        })
      }
      await event(grant, grant.installed ? "renew" : "mint")
    } catch (error) {
      if (untrackedToken) await deps.issuer.revoke(untrackedToken).catch(() => undefined)
      if (rejectionRef) await revokeToken(rejectionRef).catch(() => undefined)
      await mutate(sandboxId, async () => {
        const current = await deps.store.read(sandboxId)
        if (current?.id === grant.id && current.phase === "active") {
          await deps.store.write({ ...current, retryAt: now() + 5 * 60_000 })
        }
      })
      await event(grant, "failure")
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
      await event(pending, "revoke")
      return pending
    })
    if (!cut || cut.phase === "revoked") return "revoked"
    await flights.get(sandboxId)?.catch(() => undefined)
    const finish = () => mutate(sandboxId, async () => {
      const grant = await deps.store.read(sandboxId)
      if (!grant || grant.phase === "revoked") return "revoked"
      let provider: SandboxEgressCredentials | undefined
      let destroyed = false
      if (grant.installationAttempted) {
        try {
          provider = await deps.provider(sandboxId)
          await provider.destroyGithubSecrets(sandboxId, grant.id)
          destroyed = true
        } catch {
          // Token revocation proceeds independently of provider availability.
        }
      }
      const revokedTokens = await Promise.allSettled(grant.tokenRefs.map(revokeToken))
      const remaining = grant.tokenRefs.filter((_, index) => revokedTokens[index]?.status !== "fulfilled")
      let rulesRemoved = !grant.installationAttempted
      if (destroyed && provider) {
        try {
          rulesRemoved = await provider.removeGithubRules(sandboxId, grant.id) === "removed"
        } catch {
          // A later wake or retry can finish removing the rules.
        }
      }
      const phase = rulesRemoved && remaining.length === 0 ? "revoked" : "revocation-pending"
      await deps.store.write({ ...grant, phase, tokenRefs: remaining, retryAt: now() + 60_000 })
      if (phase === "revocation-pending") await event(grant, "failure")
      return phase
    })
    return deps.store.renewalLock ? deps.store.renewalLock(sandboxId, finish) : finish()
  }

  return {
    async grant(request: Omit<GithubGrant, "id" | "phase" | "tokenRefs" | "installed" | "installationAttempted" | "renewAt" | "retryAt">) {
      const age = request.expiresAt - now()
      if (!Number.isFinite(age) || age <= 0 || age > maximumGrantAge ||
        !/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_.-]{1,100}$/i.test(request.repository.name) ||
        /\/(?:\.|\.\.)$/.test(request.repository.name) ||
        !Number.isSafeInteger(request.repository.id) || request.repository.id <= 0 ||
        !request.profileRef || !request.approver || !request.sandboxId) {
        throw new GithubGrantError("github_grant_invalid", "The GitHub grant request is invalid.")
      }
      await mutate(request.sandboxId, async () => {
        const existing = await deps.store.read(request.sandboxId)
        if (existing && existing.phase !== "revoked") {
          throw new GithubGrantError("github_grant_exists", "This sandbox already has a GitHub grant.")
        }
        if (await deps.legacyAccess(request.sandboxId)) {
          throw new GithubGrantError("github_legacy_access_present", "The sandbox already has legacy GitHub access.")
        }
        await deps.provider(request.sandboxId)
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
