import type { SandboxProviderResolver } from "../adapters.js"
import { createHostGithubGrants, hostGithubGrantStore } from "./host-grants.js"
import { startGithubGrantMaintenance } from "./maintenance.js"

export { createHostGithubProfiles } from "./host-profiles.js"
export { GithubGrantError } from "./grants.js"
export { createHostGithubGrants } from "./host-grants.js"

export function startGatewayGithubGrants(
  persist: boolean,
  resolveProvider: SandboxProviderResolver,
) {
  return persist
    ? startGithubGrantMaintenance(hostGithubGrantStore(), createHostGithubGrants(resolveProvider))
    : undefined
}
