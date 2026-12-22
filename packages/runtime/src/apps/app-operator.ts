import { randomBytes } from "node:crypto"
import { hasSessionCredential } from "../sessions/credentials.js"

export function appOperatorEnabled(appId: string): boolean {
  return process.env.AGENTPROTO_OPERATOR_APPS?.split(",").some(id => id.trim() === appId) ?? false
}

export const APP_OPERATOR_HEADER = "x-agentproto-app-operator"

interface Grant {
  appId: string
  sessionId: string
  expiresAt: number
  allowTools: ReadonlySet<string> | undefined
  denyTools: ReadonlySet<string> | undefined
}

const grants = new Map<string, Grant>()
const maxGrants = 128
const lifetimeMs = 30 * 60_000

export function appOperatorUrl(
  appId: string,
  base: string | undefined,
  sessionId: string,
  allowTools: ReadonlySet<string> | undefined,
  denyTools: ReadonlySet<string> | undefined,
): string | undefined {
  if (!base || !appOperatorEnabled(appId) || !hasSessionCredential(sessionId)) return undefined
  let url: URL
  try { url = new URL(base) } catch { return undefined }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) return undefined
  const now = Date.now()
  for (const [token, grant] of grants) {
    if (grant.expiresAt <= now || !hasSessionCredential(grant.sessionId)) grants.delete(token)
  }
  if (grants.size >= maxGrants) return undefined
  const token = randomBytes(32).toString("base64url")
  grants.set(token, { appId, sessionId, expiresAt: now + lifetimeMs, allowTools, denyTools })
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/apps/${encodeURIComponent(appId)}/ui`
  url.search = ""
  url.hash = `operator=${token}`
  return url.href
}

export function resolveAppOperator(appId: string, token: string | string[] | undefined): Grant | undefined {
  if (typeof token !== "string") return undefined
  const grant = grants.get(token)
  if (!grant || grant.appId !== appId || !appOperatorEnabled(appId)) return undefined
  if (grant.expiresAt <= Date.now() || !hasSessionCredential(grant.sessionId)) {
    grants.delete(token)
    return undefined
  }
  return grant
}
