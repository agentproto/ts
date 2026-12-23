/**
 * Blind-secrets session port for `agent_start.secrets`.
 *
 * The runtime never imports a broker implementation: it talks to a
 * `SecretSessionProvider` that opens a broker session limited to the named
 * secrets and returns the environment to hand the agent (fake tokens, proxy
 * and CA variables) plus a revoke function. The daemon installs one provider
 * at boot (`installSecretSessionProvider`); a spawn reads it back.
 *
 * Nothing here handles a real secret value: the provider only ever returns
 * fakes, and a revoke handle is kept per session until the session ends.
 */

import { z } from "zod"

const SPACE_SEGMENT = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** A vault space: `project/env` (segments `[a-z0-9_-]`, 32 chars max, never `legacy`) or the literal `legacy`. */
export function isValidSpaceName(space: unknown): space is string {
  if (typeof space !== "string") return false
  if (space === "legacy") return true
  const parts = space.split("/")
  return parts.length === 2 && parts.every(p => SPACE_SEGMENT.test(p) && p !== "legacy")
}

const spaceNameSchema = z.string().refine(isValidSpaceName, { message: "expected a space like project/env" })

/** `agent_start.secrets` input: blind-secrets session for a local spawn. */
export const secretsInputSchema = z
  .object({
    mode: z.literal("blind"),
    allow: z.array(z.string().min(1)).max(64).optional(),
    /** Vault spaces (`project/env`), or `"default"` for the workspace's entry in the daemon's local config. */
    spaces: z.union([z.literal("default"), z.array(spaceNameSchema).min(1).max(16)]).optional(),
    allowHosts: z.array(z.string().min(1)).max(64).optional(),
  })
  .strict()
  .refine(v => v.allow !== undefined || v.spaces !== undefined, { message: "name `allow`, `spaces`, or both" })

/** What a spawn asks the provider for. */
export interface SecretSessionRequest {
  sessionId: string
  /** Secret names the session may hold fakes for (empty = none). */
  allow: string[]
  /** Vault spaces the session is limited to (agent-lane providers only; already resolved and validated). */
  spaces?: string[]
  /** When set, the session is closed to every host outside this list. */
  allowHosts?: string[]
}

/** Extra fields a spawn passes to the provider beyond the secret names. */
export function secretRequestExtras(
  secrets: { allowHosts?: string[] },
  spaces: string[] | undefined,
): Pick<SecretSessionRequest, "allowHosts" | "spaces"> {
  return {
    ...(spaces?.length ? { spaces } : {}),
    ...(secrets.allowHosts ? { allowHosts: secrets.allowHosts } : {}),
  }
}

/** The opened session: env for the agent process and its revoke handle. */
export interface SecretSessionGrant {
  env: Record<string, string>
  revoke(): Promise<void>
}

export type SecretSessionProvider = ((req: SecretSessionRequest) => Promise<SecretSessionGrant>) & {
  /** True for a provider that honours `SecretSessionRequest.spaces` (the agent-lane one). */
  supportsSpaces?: boolean
}

/** The slice of a broker session `buildBlindEnv` needs. */
export interface BlindSessionLike {
  proxyUrl: string
  caBundlePath: string
  env: Record<string, string>
}

const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"] as const
const CA_VARS = [
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "AWS_CA_BUNDLE",
  "DENO_CERT",
  "GIT_SSL_CAINFO",
] as const
/** The daemon's own MCP endpoint and local tools must not go through the proxy. */
const NO_PROXY_VALUE = "localhost,127.0.0.1,::1"

/** Fake tokens first, then proxy/CA variables: the proxy settings always win over a fake named like one. */
export function buildBlindEnv(session: BlindSessionLike): Record<string, string> {
  const env: Record<string, string> = { ...session.env }
  for (const k of PROXY_VARS) env[k] = session.proxyUrl
  for (const k of CA_VARS) env[k] = session.caBundlePath
  env.NO_PROXY = NO_PROXY_VALUE
  env.no_proxy = NO_PROXY_VALUE
  return env
}

/** Structural slice of a broker admin client (`@agentproto/secrets` `BrokerAdmin`). */
export interface BrokerSessionClient {
  openSession(i: {
    label: string
    ttlSec?: number
    mode?: "closed" | "open"
    allowHosts?: string[]
    secrets?: string[]
  }): Promise<BlindSessionLike & { sessionId: string }>
  revokeSession(sessionId: string): Promise<void>
}

/** Session lifetime backstop if the daemon dies before it can revoke. */
const SESSION_TTL_SEC = 8 * 3600

/** Adapts a broker admin client to the provider port. */
export function secretSessionProviderFromBroker(broker: BrokerSessionClient): SecretSessionProvider {
  return async req => {
    const session = await broker.openSession({
      label: req.sessionId,
      ttlSec: SESSION_TTL_SEC,
      mode: req.allowHosts && req.allowHosts.length > 0 ? "closed" : "open",
      ...(req.allowHosts && req.allowHosts.length > 0 ? { allowHosts: req.allowHosts } : {}),
      secrets: req.allow,
    })
    return {
      env: buildBlindEnv(session),
      revoke: () => broker.revokeSession(session.sessionId),
    }
  }
}

/** Raised by a spawn when the broker refuses to open the session; the message carries no broker text. */
export class SecretSessionOpenError extends Error {
  constructor(cause: unknown) {
    super(`secrets session could not be opened (${cause instanceof Error ? cause.name : "error"})`)
    this.name = "SecretSessionOpenError"
  }
}

let installed: SecretSessionProvider | undefined
const held = new Map<string, SecretSessionGrant>()

/** Install (or clear, with `undefined`) the daemon-wide provider. */
export function installSecretSessionProvider(p: SecretSessionProvider | undefined): void {
  installed = p
}

export function currentSecretSessionProvider(): SecretSessionProvider | undefined {
  return installed
}

/** Remember a grant so the session's end can revoke it. */
export function holdSecretSession(sessionId: string, grant: SecretSessionGrant): void {
  held.set(sessionId, grant)
}

/** Revoke and forget a session's grant. Idempotent; a failing revoke is logged by name only. */
export async function releaseSecretSession(sessionId: string): Promise<void> {
  const grant = held.get(sessionId)
  if (!grant) return
  held.delete(sessionId)
  try {
    await grant.revoke()
  } catch (err) {
    console.warn(
      `[secrets] revoke failed for ${sessionId}: ${err instanceof Error ? err.name : "error"} (the broker session expires on its own TTL)`,
    )
  }
}

/** Whether a grant is currently held (tests, diagnostics). */
export function hasSecretSession(sessionId: string): boolean {
  return held.has(sessionId)
}
