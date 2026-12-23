/**
 * Blind secrets for a sandbox session: opens the scoped broker session on the host,
 * registers a relay token bound to the box session, and builds the env the box gets
 * (fake tokens, `HTTPS_PROXY` = the relay, `NO_PROXY`) plus the public CA PEM.
 * The broker's own proxy address and credentials never leave the host.
 */

import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentLaneEnabled } from "../agent-lane.js"
import {
  SecretSessionOpenError,
  holdSecretSession,
  secretRequestExtras,
  type SecretSessionProvider,
  type SecretSessionRequest,
} from "../../secret-session.js"
import {
  SANDBOX_RELAY_LISTEN_ENV,
  SANDBOX_RELAY_URL_ENV,
  SandboxRelay,
  isSecureProxyUrl,
  sandboxRelayEnabled,
} from "./relay.js"

/** What the box's `agent_start` receives (daemon-internal). Fakes and a public CA only. */
export interface BlindBoxSecrets {
  env: Record<string, string>
  caPem: string
}

/** Option name reserved for a later opt-in: boxes cannot answer a human approval, so such spaces are refused. */
export interface SandboxRelayOptions {
  allowApprovalSpaces?: false
}

/** Looks up a space's policy (`"approval"` means a human gate). A broker that can report it installs one. */
export type SpacePolicyLookup = (space: string) => Promise<"approval" | "auto" | undefined>

let relay: SandboxRelay | undefined
let relayUrl: string | undefined
let spacePolicy: SpacePolicyLookup | undefined

/** Install (or clear) the daemon-wide relay. */
export function installSandboxRelay(r: SandboxRelay | undefined, url?: string): void {
  relay = r
  relayUrl = r ? url : undefined
}

export function installSpacePolicyLookup(fn: SpacePolicyLookup | undefined): void {
  spacePolicy = fn
}

export function currentSandboxRelay(): SandboxRelay | undefined {
  return relay
}

export type SandboxSecretsGate = { ok: true } | { ok: false; code: "secrets_unsupported_target"; message: string }

/** `agent_start.secrets` on a sandbox is allowed only with the relay flag, the agent lane flag and a running relay. */
export function sandboxSecretsGate(env: NodeJS.ProcessEnv = process.env): SandboxSecretsGate {
  if (sandboxRelayEnabled(env) && agentLaneEnabled(env) && relay && relayUrl) return { ok: true }
  return {
    ok: false,
    code: "secrets_unsupported_target",
    message:
      "agent_start: `secrets` is only supported for local spawns (not `cloud` or a device), and for `sandbox` only " +
      "when the daemon runs the secrets relay (AGENTPROTO_SECRETS_SANDBOX_RELAY=1, AGENTPROTO_SECRETS_AGENT_LANE=1).",
  }
}

/** Refuse spaces whose policy needs a human approval, unless the (reserved) option allows them. */
export async function refuseApprovalSpaces(
  spaces: string[] | undefined,
  opts: SandboxRelayOptions = {},
): Promise<{ ok: true } | { ok: false; code: "secrets_sandbox_approval_space"; message: string }> {
  if (!spaces?.length || !spacePolicy || opts.allowApprovalSpaces) return { ok: true }
  for (const space of spaces) {
    if ((await spacePolicy(space).catch(() => undefined)) === "approval") {
      return {
        ok: false,
        code: "secrets_sandbox_approval_space",
        message: `agent_start: space "${space}" requires human approval, which a sandbox session cannot answer; use a local spawn.`,
      }
    }
  }
  return { ok: true }
}

const PROXY_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "NO_PROXY", "no_proxy"])
const CA_KEYS = new Set([
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "AWS_CA_BUNDLE",
  "DENO_CERT",
  "GIT_SSL_CAINFO",
])

/** Env var names the box daemon accepts from the host for a blind session. */
export const BOX_CA_ENV_NAMES: readonly string[] = [...CA_KEYS]

export interface OpenedBoxSecrets {
  box: BlindBoxSecrets
  /** Revokes the relay token (cutting open tunnels) and the broker session. */
  revoke(): Promise<void>
}

/**
 * Opens the broker session for a box and wires the relay. Throws if the relay is not
 * usable; a half-open broker session is revoked before the error leaves.
 */
export async function openBoxSecretSession(input: {
  provider: SecretSessionProvider
  request: SecretSessionRequest
  boxSessionId: string
  env?: NodeJS.ProcessEnv
}): Promise<OpenedBoxSecrets> {
  const url = relayUrl
  if (!relay || !url || !isSecureProxyUrl(url)) throw new Error("sandbox relay is not available")
  const grant = await input.provider(input.request)
  try {
    const upstream = grant.env.HTTPS_PROXY ?? grant.env.https_proxy
    const caPath = grant.env.SSL_CERT_FILE
    if (!upstream || !caPath) throw new Error("broker session has no proxy or CA")
    const registered = relay.register(input.boxSessionId, upstream)
    if (!registered) throw new Error("broker proxy is not loopback")
    const caPem = await readFile(caPath, "utf8")
    const relayProxy = new URL(url)
    relayProxy.username = encodeURIComponent(input.boxSessionId)
    relayProxy.password = registered.token
    const boxEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(grant.env)) {
      if (!PROXY_KEYS.has(k) && !CA_KEYS.has(k)) boxEnv[k] = v
    }
    boxEnv.HTTPS_PROXY = relayProxy.toString()
    boxEnv.https_proxy = relayProxy.toString()
    boxEnv.NO_PROXY = "localhost,127.0.0.1,::1"
    boxEnv.no_proxy = boxEnv.NO_PROXY
    const boxSessionId = input.boxSessionId
    const r = relay
    return {
      box: { env: boxEnv, caPem },
      revoke: async () => {
        r.revokeSession(boxSessionId)
        await grant.revoke()
      },
    }
  } catch (err) {
    relay.revokeSession(input.boxSessionId)
    await grant.revoke().catch(() => undefined)
    throw err
  }
}

/**
 * Boot wiring: starts the relay listener when both flags are on and a box-facing URL is
 * configured. Failure only disables sandbox secrets; it never stops the daemon.
 */
export async function installSandboxRelayFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!sandboxRelayEnabled(env) || !agentLaneEnabled(env)) return
  const url = env[SANDBOX_RELAY_URL_ENV]?.trim()
  if (!url || !isSecureProxyUrl(url)) {
    console.warn(`[secrets] sandbox relay disabled: ${SANDBOX_RELAY_URL_ENV} must be an https (or loopback http) URL`)
    return
  }
  const listen = env[SANDBOX_RELAY_LISTEN_ENV]?.trim() || "127.0.0.1:0"
  const idx = listen.lastIndexOf(":")
  const host = listen.slice(0, idx).replace(/^\[|\]$/g, "") || "127.0.0.1"
  const port = Number(listen.slice(idx + 1))
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.warn(`[secrets] sandbox relay disabled: bad ${SANDBOX_RELAY_LISTEN_ENV}`)
    return
  }
  try {
    const r = new SandboxRelay()
    await r.listen(host, port)
    installSandboxRelay(r, url)
  } catch (err) {
    console.warn(`[secrets] sandbox relay not started (${err instanceof Error ? err.name : "error"})`)
  }
}

const RESERVED_BOX_ENV = /^(AGENTPROTO_|LD_|DYLD_|NODE_OPTIONS$|PATH$|HOME$|SHELL$|BASH_ENV$|ENV$)/i

/**
 * BOX side: turns the host's `blindSecrets` block into the child's env. The CA PEM (public)
 * is written to a private temp dir and the CA variables point at it. Names that could
 * redirect execution (`PATH`, `LD_*`, `NODE_OPTIONS`, `AGENTPROTO_*`, ...) are dropped.
 */
export async function boxBlindEnv(
  blind: BlindBoxSecrets | undefined,
  sessionId: string,
): Promise<Record<string, string>> {
  if (!blind) return {}
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(blind.env)) {
    if (!RESERVED_BOX_ENV.test(k) && !CA_KEYS.has(k)) env[k] = v
  }
  const dir = await mkdtemp(join(tmpdir(), "agentproto-ca-"))
  const caPath = join(dir, `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.pem`)
  await writeFile(caPath, blind.caPem, { mode: 0o600 })
  for (const k of CA_KEYS) env[k] = caPath
  return env
}

/** Spawn-side wrapper: opens the box secrets (if the spawn asked for any) and holds the grant for the session's end. */
export async function openBlindBoxSecrets(
  provider: SecretSessionProvider | undefined,
  secrets: { allow?: string[]; allowHosts?: string[] } | undefined,
  spaces: string[] | undefined,
  boxSessionId: string,
): Promise<{ ok: true; box?: BlindBoxSecrets } | { ok: false; message: string }> {
  if (!secrets || !provider) return { ok: true }
  try {
    const opened = await openBoxSecretSession({
      provider,
      request: { sessionId: boxSessionId, allow: secrets.allow ?? [], ...secretRequestExtras(secrets, spaces) },
      boxSessionId,
    })
    holdSecretSession(boxSessionId, { env: {}, revoke: opened.revoke })
    return { ok: true, box: opened.box }
  } catch (err) {
    return { ok: false, message: new SecretSessionOpenError(err).message }
  }
}
