/**
 * Agent-lane wiring for `agent_start.secrets`.
 *
 * Off by default: with only `AGENTPROTO_SECRETS_BROKER_DIR` set, the daemon keeps
 * using the broker's admin lane (names only). Setting `AGENTPROTO_SECRETS_AGENT_LANE=1`
 * switches the provider to the broker's agent socket: a session is opened and revoked
 * through the agent API, scoped to vault spaces and/or secret names, and the daemon
 * never needs the admin socket. `AGENTPROTO_SECRETS_AGENT_SOCK` names another agent
 * socket (for example the public one of an isolated install).
 *
 * Only fakes, the proxy address and the CA path cross this module; it never handles
 * a real value.
 */

import { z } from "zod"
import {
  secretSessionProviderFromBroker,
  buildBlindEnv,
  isValidSpaceName,
  installSecretSessionProvider,
  type BrokerSessionClient,
  type SecretSessionProvider,
  type SecretSessionRequest,
} from "../secret-session.js"
import { EnvTemplateError, isValidFakeToken, renderEnvTemplate } from "./env-template.js"

/** The slice of the adapter's `LocalBrokerAgent` the provider needs. */
export interface AgentLaneClient {
  openSession(i: {
    label: string
    ttlSec?: number
    spaces?: string[]
    secrets?: string[]
    allowHosts?: string[]
    /** Distinct env-template references (`NAME` / `NAME.part`), sorted. */
    refs?: string[]
  }): Promise<{
    sessionId: string
    proxyUrl: string
    caBundlePath: string
    env: Record<string, string>
    /** Reference → the session's fake token, for each requested `refs` entry. */
    tokens?: Record<string, string>
  }>
  revokeSession(sessionId: string): Promise<void>
}

/** Provider backed by the agent lane. The session lifetime is the daemon's own ceiling. */
export function secretSessionProviderFromAgentLane(agent: AgentLaneClient): SecretSessionProvider {
  const provider: SecretSessionProvider = async (req: SecretSessionRequest) => {
    const template = req.envTemplate
    let session: Awaited<ReturnType<AgentLaneClient["openSession"]>>
    try {
      session = await agent.openSession({
        label: req.sessionId,
        ...(req.spaces?.length ? { spaces: req.spaces } : {}),
        ...(req.allow.length ? { secrets: req.allow } : {}),
        ...(req.allowHosts?.length ? { allowHosts: req.allowHosts } : {}),
        ...(template?.refs.length ? { refs: template.refs } : {}),
      })
    } catch (err) {
      // The broker gives one neutral answer for a reference that is unknown or outside the session's scope.
      if (template?.refs.length && (err as { code?: unknown } | null)?.code === "invalid_argument") {
        throw new EnvTemplateError("envTemplate refused: a reference is unknown or outside the session's spaces, or the scope is invalid")
      }
      throw err
    }
    const revoke = () => agent.revokeSession(session.sessionId)
    let templateEnv: Record<string, string> = {}
    if (template) {
      try {
        const tokens = session.tokens ?? {}
        for (const ref of template.refs) {
          if (!isValidFakeToken(Object.prototype.hasOwnProperty.call(tokens, ref) ? tokens[ref] : undefined)) {
            throw new EnvTemplateError("envTemplate refused: the broker returned no usable token for a reference")
          }
        }
        templateEnv = renderEnvTemplate(template, tokens)
        // A variable a secret of the session also declares is accepted only with that secret's token.
        for (const [k, v] of Object.entries(templateEnv)) {
          if (Object.prototype.hasOwnProperty.call(session.env, k) && session.env[k] !== v) {
            throw new EnvTemplateError(`envTemplate refused: variable ${k} is also declared by a secret of the session with another token`)
          }
        }
      } catch (err) {
        await revoke().catch(() => undefined)
        throw err
      }
    }
    // Template first: proxy and CA variables always win over a template line of the same name.
    return { env: { ...templateEnv, ...buildBlindEnv(session) }, revoke }
  }
  provider.supportsSpaces = true
  provider.supportsEnvTemplate = true
  return provider
}

const truthy = (v: string | undefined): boolean => /^(1|true|yes|on)$/i.test(v?.trim() ?? "")

/** Whether the daemon environment asks for the agent-lane broker path. */
export function agentLaneEnabled(env: NodeJS.ProcessEnv): boolean {
  return truthy(env.AGENTPROTO_SECRETS_AGENT_LANE)
}

/**
 * Boot wiring: installs the blind-secrets provider named by the environment. No-op
 * without a broker directory (or agent socket, on the agent lane). A missing adapter
 * only disables `agent_start.secrets`; it never stops the daemon.
 */
export async function installSecretsBrokerFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const dir = env.AGENTPROTO_SECRETS_BROKER_DIR?.trim()
  const agentSock = env.AGENTPROTO_SECRETS_AGENT_SOCK?.trim()
  const lane = agentLaneEnabled(env)
  if (!(lane ? dir || agentSock : dir)) return
  try {
    // Non-literal specifier: the adapter is loaded only when a broker is configured, and
    // its types stay out of this package's declaration build.
    const adapterModule = "@agentproto/secrets-broker-local"
    const mod = (await import(adapterModule)) as {
      LocalBroker: new (o: { stateDir: string }) => BrokerSessionClient
      LocalBrokerAgent: new (o: { agentSocket: string }) => AgentLaneClient
    }
    if (lane) {
      const socket = agentSock || `${dir!.replace(/\/+$/, "")}/agent.sock`
      installSecretSessionProvider(secretSessionProviderFromAgentLane(new mod.LocalBrokerAgent({ agentSocket: socket })))
      // Sandbox relay (own flag): after the provider, so a failure here never disables local secrets.
      await (await import("./sandbox-relay/session.js")).installSandboxRelayFromEnv(env)
    } else {
      installSecretSessionProvider(secretSessionProviderFromBroker(new mod.LocalBroker({ stateDir: dir! })))
    }
  } catch (err) {
    console.warn(`[secrets] broker adapter not available (${err instanceof Error ? err.name : "error"}); agent_start.secrets is disabled`)
  }
}

const spaceListSchema = z.array(z.string().refine(isValidSpaceName)).min(1).max(16)

/**
 * The workspace's default spaces from the daemon's local config
 * (`secrets.defaultSpaces.<workspace slug>`), if any. Only the requested entry is
 * validated: a malformed entry for another workspace never hides this one.
 */
export function defaultSpacesFromConfig(config: unknown, workspaceSlug: string | undefined): string[] | undefined {
  if (!workspaceSlug || !config || typeof config !== "object") return undefined
  const block = (config as { secrets?: { defaultSpaces?: unknown } }).secrets?.defaultSpaces
  if (!block || typeof block !== "object" || !Object.prototype.hasOwnProperty.call(block, workspaceSlug)) return undefined
  const parsed = spaceListSchema.safeParse((block as Record<string, unknown>)[workspaceSlug])
  return parsed.success ? parsed.data : undefined
}

export type ResolvedSecretSpaces =
  | { ok: true; spaces?: string[] }
  | { ok: false; code: "secrets_spaces_unsupported" | "secrets_spaces_unresolved"; message: string }

/**
 * Turns the `spaces` field of `agent_start.secrets` into a concrete list: an explicit list
 * passes (it was validated by the schema), `"default"` is looked up through `lookupDefault`.
 * Refused when the installed provider cannot scope by space (the admin lane).
 */
export async function resolveSecretSpaces(
  spaces: string[] | "default" | undefined,
  provider: SecretSessionProvider,
  lookupDefault: () => Promise<string[] | undefined>,
): Promise<ResolvedSecretSpaces> {
  if (spaces === undefined) return { ok: true }
  if (!provider.supportsSpaces) {
    return {
      ok: false,
      code: "secrets_spaces_unsupported",
      message:
        "agent_start: `secrets.spaces` needs the broker's agent lane (set AGENTPROTO_SECRETS_AGENT_LANE=1 on the daemon); " +
        "use `allow` with secret names otherwise.",
    }
  }
  if (spaces !== "default") return { ok: true, spaces: [...new Set(spaces)] }
  const found = await lookupDefault()
  if (!found?.length) {
    return {
      ok: false,
      code: "secrets_spaces_unresolved",
      message:
        "agent_start: `secrets.spaces: \"default\"` found no default spaces for this workspace " +
        "(daemon config `secrets.defaultSpaces.<workspace slug>`).",
    }
  }
  return { ok: true, spaces: [...new Set(found)] }
}
