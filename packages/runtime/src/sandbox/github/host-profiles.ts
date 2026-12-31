import { deleteKeychainToken, readKeychainToken, writeKeychainToken } from "@agentproto/auth"
import { join } from "node:path"
import { agentprotoHome } from "../../agentproto-home.js"
import { createGithubAppClient } from "./app-client.js"
import { createGithubProfileStore, type GithubProfileKeychain } from "./profiles.js"

function keychain(service: string): GithubProfileKeychain {
  return {
    put: (ref, value) => writeKeychainToken(service, ref, value, { allowArgumentFallback: false }),
    get: (ref) => readKeychainToken(service, ref),
    remove: async (ref) => { await deleteKeychainToken(service, ref) },
  }
}

export function createHostGithubProfiles(opts: { directory?: string; keys?: GithubProfileKeychain; fetch?: typeof globalThis.fetch } = {}) {
  const profiles = createGithubProfileStore(
    opts.directory ?? join(agentprotoHome(), "github-app-profiles"), opts.keys ?? keychain("agentproto.github.app"),
  )
  const issuer = createGithubAppClient({
    profile: profiles.read, privateKey: profiles.privateKey, ...(opts.fetch ? { fetch: opts.fetch } : {}),
  })
  return { ...profiles, verify: issuer.verify, issuer }
}

export function createHostGithubTokenVault() {
  return keychain("agentproto.github.installation-token")
}
