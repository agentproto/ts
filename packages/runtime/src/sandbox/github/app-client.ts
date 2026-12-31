import { createPrivateKey, sign } from "node:crypto"
import {
  GithubGrantError, type GithubGrantIssuer, type GithubInstallationIdentity, type GithubRepository,
  githubGrantPermissions, matchesGithubGrantPermissions,
} from "./grants.js"

const githubApi = "https://api.github.com"

export interface GithubAppProfile {
  ref: string
  appId: number
  installationId: number
  owner: string
  enabled: boolean
}

type Permissions = typeof githubGrantPermissions
type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonObject : {}
}

function repositories(value: unknown): GithubRepository[] {
  if (!Array.isArray(value)) return []
  const result: GithubRepository[] = []
  for (const entry of value) {
    const { id, full_name: name } = object(entry)
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof name !== "string") return []
    result.push({ id, name })
  }
  return result
}

function permissions(value: unknown): Record<string, string> {
  const entries = Object.entries(object(value))
  if (entries.some(([, access]) => typeof access !== "string")) return {}
  return Object.fromEntries(entries) as Record<string, string>
}

function jwt(profile: GithubAppProfile, pem: string, now: number): string {
  try {
    const key = createPrivateKey(pem)
    if (key.asymmetricKeyType !== "rsa") throw new Error("Expected an RSA key")
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const timestamp = Math.floor(now / 1000)
    const claims = [
      encode({ alg: "RS256", typ: "JWT" }),
      encode({ iat: timestamp - 60, exp: timestamp + 8 * 60, iss: String(profile.appId) }),
    ].join(".")
    return `${claims}.${sign("RSA-SHA256", Buffer.from(claims), key).toString("base64url")}`
  } catch {
    throw new GithubGrantError("github_app_key_invalid", "The GitHub App private key is invalid.")
  }
}

export function createGithubAppClient(deps: {
  profile(ref: string): Promise<GithubAppProfile | undefined>
  privateKey(ref: string): Promise<string | undefined>
  fetch?: typeof globalThis.fetch
  now?: () => number
}): GithubGrantIssuer & { verify(ref: string): Promise<GithubAppProfile> } {
  const fetcher = deps.fetch ?? globalThis.fetch
  const now = deps.now ?? Date.now

  async function request(path: string, auth: string, method = "GET", body?: object): Promise<Response> {
    try {
      return await fetcher(`${githubApi}${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${auth}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      throw new GithubGrantError("github_app_api_unavailable", "The GitHub API could not be reached.")
    }
  }

  async function json(response: Response, expectedStatus: number): Promise<JsonObject> {
    if (response.status !== expectedStatus) {
      throw new GithubGrantError("github_app_api_rejected", `GitHub rejected the request (HTTP ${response.status}).`)
    }
    try {
      return object(await response.json())
    } catch {
      throw new GithubGrantError("github_app_api_invalid_response", "GitHub returned an invalid response.")
    }
  }

  async function installation(ref: string, expected?: GithubInstallationIdentity) {
    const profile = await deps.profile(ref)
    if (!profile) throw new GithubGrantError("github_profile_not_found", "The GitHub App profile was not found.")
    if (!profile.enabled) throw new GithubGrantError("github_profile_disabled", "The GitHub App profile is disabled.")
    if (!Number.isSafeInteger(profile.appId) || profile.appId <= 0 ||
      !Number.isSafeInteger(profile.installationId) || profile.installationId <= 0) {
      throw new GithubGrantError("github_profile_invalid", "The GitHub App profile is invalid.")
    }
    if (expected && (expected.appId !== profile.appId || expected.installationId !== profile.installationId ||
      expected.owner.toLowerCase() !== profile.owner.toLowerCase())) {
      throw new GithubGrantError("github_installation_mismatch", "The GitHub App installation could not be verified.")
    }
    let pem: string | undefined
    try {
      pem = await deps.privateKey(ref)
    } catch {
      throw new GithubGrantError("github_app_key_unavailable", "The GitHub App private key could not be read.")
    }
    if (!pem) throw new GithubGrantError("github_app_key_unavailable", "The GitHub App private key is missing.")
    const auth = jwt(profile, pem, now())
    const info = await json(await request(`/app/installations/${profile.installationId}`, auth), 200)
    const owner = object(info.account).login
    if (info.id !== profile.installationId || info.app_id !== profile.appId ||
      typeof owner !== "string" || owner.toLowerCase() !== profile.owner.toLowerCase() ||
      info.suspended_at !== null) {
      throw new GithubGrantError("github_installation_mismatch", "The GitHub App installation could not be verified.")
    }
    return { profile, auth }
  }

  return {
    async verify(ref) {
      return (await installation(ref)).profile
    },
    async mint(ref: string, repositoryId: number, requested: Permissions, expected?: GithubInstallationIdentity) {
      if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
        throw new GithubGrantError("github_repo_not_allowed", "The requested repository is not allowed.")
      }
      if (!matchesGithubGrantPermissions(requested)) {
        throw new GithubGrantError("github_token_scope_unverified", "The requested GitHub permissions do not match the grant policy.")
      }
      const { profile, auth } = await installation(ref, expected)
      const result = await json(await request(
        `/app/installations/${profile.installationId}/access_tokens`, auth, "POST",
        { repository_ids: [repositoryId], permissions: githubGrantPermissions },
      ), 201)
      if (typeof result.token !== "string" || !result.token) {
        throw new GithubGrantError("github_app_api_invalid_response", "GitHub returned an invalid token response.")
      }
      const repos = repositories(result.repositories)
      return {
        token: result.token,
        expiresAt: typeof result.expires_at === "string" ? Date.parse(result.expires_at) : NaN,
        permissions: permissions(result.permissions),
        repositories: repos.every(repo => repo.name.split("/")[0]?.toLowerCase() === profile.owner.toLowerCase())
          ? repos : [],
      }
    },
    async visibleRepositories(token) {
      const response = await request("/installation/repositories?per_page=2", token)
      const visible = await json(response, 200)
      if (visible.total_count !== 1 || response.headers.has("link")) return []
      return repositories(visible.repositories)
    },
    async revoke(token) {
      const response = await request("/installation/token", token, "DELETE")
      // With the token itself as authentication, a 401 means it is unusable.
      if (response.status !== 204 && response.status !== 401) {
        throw new GithubGrantError("github_token_revocation_failed", "GitHub could not confirm token revocation.")
      }
    },
  }
}
