import { userInfo } from "node:os"
import { join } from "node:path"
import { requireSandboxEgressCredentials } from "@agentproto/sandbox"
import { agentprotoHome } from "../../agentproto-home.js"
import { makeSandboxCredsStore, makeSandboxResolver, type SandboxProviderResolver } from "../adapters.js"
import { readSandboxLedger } from "../ledger.js"
import { createGithubGrantStore } from "./grant-store.js"
import { createGithubGrantKernel, GithubGrantError, type GithubRepository } from "./grants.js"
import { inspectLegacyGithubAccess } from "./legacy.js"
import { createHostGithubProfiles, createHostGithubTokenVault } from "./host-profiles.js"

const approvalDurationMs = 7 * 24 * 60 * 60_000

export function hostGithubGrantStore() {
  return createGithubGrantStore(join(agentprotoHome(), "github-sandbox-grants"))
}

export function createHostGithubGrants(
  resolveProvider: SandboxProviderResolver = makeSandboxResolver(makeSandboxCredsStore()),
) {
  const store = hostGithubGrantStore()
  const profiles = createHostGithubProfiles()
  const row = (sandboxId: string) => readSandboxLedger().find(entry => entry.sandboxId === sandboxId)
  const kernel = createGithubGrantKernel({
    store, issuer: profiles.issuer, vault: createHostGithubTokenVault(),
    async provider(sandboxId) {
      const slug = (await store.read(sandboxId))?.providerSlug ?? row(sandboxId)?.provider
      if (!slug) throw new GithubGrantError("github_sandbox_not_found", "The sandbox is not in the host ledger.")
      const handle = await resolveProvider(slug)
      return requireSandboxEgressCredentials(handle?.provider ?? {})
    },
    async legacyAccess(sandboxId) {
      const entry = row(sandboxId)
      if (entry?.gitTokenWorkspace !== undefined) return true
      // An existing grant was scanned at approval. Renewal does not wake a paused sandbox.
      const grant = await store.read(sandboxId)
      if (grant && grant.phase !== "revoked") return false
      if (!entry) throw new GithubGrantError("github_sandbox_not_found", "The sandbox is not in the host ledger.")
      try {
        const handle = await resolveProvider(entry.provider)
        const box = await handle?.provider.connectForExec?.(
          sandboxId, { provider: entry.provider, config: {} }, { env: {} },
        )
        if (!box?.exec || box.sandboxId !== sandboxId) throw new Error("The sandbox cannot be inspected.")
        return await inspectLegacyGithubAccess(input => box.exec!(input), entry.cwd)
      } catch {
        throw new GithubGrantError("github_legacy_check_failed", "The sandbox could not be checked for legacy GitHub credentials.")
      }
    },
  })

  return {
    ...kernel,
    async grantGithub(sandboxId: string, profileRef: string, repository: GithubRepository) {
      const entry = row(sandboxId)
      if (!entry || entry.state === "gone" || entry.state === "stopped") {
        throw new GithubGrantError("github_sandbox_not_found", "The sandbox is not available in the host ledger.")
      }
      const profile = await profiles.read(profileRef)
      if (!profile) throw new GithubGrantError("github_profile_not_found", "The GitHub App profile was not found.")
      if (!profile.enabled) throw new GithubGrantError("github_profile_disabled", "The GitHub App profile is disabled.")
      if (repository.name.split("/")[0]?.toLowerCase() !== profile.owner.toLowerCase()) {
        throw new GithubGrantError("github_repo_not_allowed", "The requested repository is not allowed.")
      }
      await kernel.grant({
        sandboxId, profileRef, repository, providerSlug: entry.provider,
        approver: userInfo().username, expiresAt: Date.now() + approvalDurationMs,
        installation: { appId: profile.appId, installationId: profile.installationId, owner: profile.owner },
      })
      return { sandboxId, repository, status: "granted" as const }
    },
    async revokeGithub(sandboxId: string) {
      return { sandboxId, status: await kernel.revoke(sandboxId) }
    },
  }
}
