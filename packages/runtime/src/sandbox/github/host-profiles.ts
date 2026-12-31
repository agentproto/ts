import { join } from "node:path"
import { deleteKeychainToken, readKeychainToken, writeKeychainToken } from "@agentproto/auth"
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

export function createHostGithubProfiles() {
  const profiles = createGithubProfileStore(
    join(agentprotoHome(), "github-app-profiles"), keychain("agentproto.github.app"),
  )
  const issuer = createGithubAppClient({ profile: profiles.read, privateKey: profiles.privateKey })
  return { ...profiles, verify: issuer.verify, issuer }
}

export function createHostGithubTokenVault() {
  return keychain("agentproto.github.installation-token")
}
