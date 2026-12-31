/**
 * Cloudflare connector-token tunnel provider -- `cloudflare-token`.
 *
 * For a tunnel created elsewhere (another machine, a provisioning service the
 * daemon does not hold the key of): the daemon only receives the connector
 * token of that one tunnel, never the credential that can create or manage
 * tunnels.
 *
 * The token is never stored in the creds file: setup stores the hostname and
 * the path of an owner-only (0600) file holding the token. The file must sit
 * directly in the daemon's agentproto home directory, be a regular file owned
 * by this user, with link count 1 and mode exactly 0600. The token is read
 * from that file on validation and again at every start and every connector
 * (re)spawn, and passed to `cloudflared tunnel --no-autoupdate run` only
 * through `TUNNEL_TOKEN` in a closed environment -- never argv, never a log,
 * never a tool result. `cloudflared` uses the tunnel's remote (Cloudflare)
 * ingress; the daemon does not create or delete anything on Cloudflare's side.
 *
 * Only the owner may configure it: `validateSetup` requires the operator's
 * proof and refuses every other caller.
 */

import { createHash } from "node:crypto"
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import { isIP } from "node:net"
import { dirname, resolve } from "node:path"

import type { SetupField } from "@agentproto/provider-kit"

import { agentprotoHome } from "../agentproto-home.js"
import { refuseSecretRead } from "../access/protected-files.js"
import { currentCallerProof } from "../operator-proof/context.js"
import {
  CloudflaredRunner,
  cloudflaredOnPath,
  type CloudflaredRunnerDeps,
} from "./cloudflared-runner.js"
import type {
  ProviderStartOptions,
  ProviderStartResult,
  RemoteProvider,
  TunnelProviderCapabilities,
  TunnelProviderHandle,
} from "./types.js"
import { TunnelStartAbortedError } from "./types.js"

export const CLOUDFLARE_TOKEN_SLUG = "cloudflare-token"

export const TOKEN_CAPABILITIES: TunnelProviderCapabilities = {
  stableUrl: true,
  autostart: true,
  customDomain: true,
  requiresAuth: true,
  hasApi: false,
}

export const TOKEN_SETUP_FIELDS: readonly SetupField[] = [
  {
    name: "hostname",
    description:
      "cloudflare-token: public hostname routed by the externally created Cloudflare tunnel (e.g. daemon.example.com).",
    required: true,
    sensitive: false,
  },
  {
    name: "connectorTokenFile",
    description:
      "cloudflare-token: path to the owner-only (mode 0600) file holding only this tunnel's connector token, directly inside the agentproto home directory; read at start and passed to cloudflared via TUNNEL_TOKEN, never displayed or returned.",
    required: true,
    sensitive: true,
  },
]

export interface CloudflareTokenCreds {
  hostname: string
  connectorTokenFile: string
}

export interface CloudflareTokenConfig {
  hostname: string
  connectorTokenFile: string
}

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const TOKEN_RE = /^[^\s\u0000-\u001f\u007f]{16,4096}$/
const MAX_TOKEN_FILE_BYTES = 4096

/** Validate and normalize the public hostname of a cloudflare-token tunnel. */
export function validateCloudflareTokenHostname(raw: string): string {
  if (typeof raw !== "string") throw new Error("cloudflare-token: hostname must be a valid public DNS name")
  const hostname = raw.trim().toLowerCase().replace(/\.$/, "")
  if (hostname.length > 253 || isIP(hostname) !== 0 || !HOSTNAME_RE.test(hostname)) {
    throw new Error("cloudflare-token: hostname must be a valid public DNS name")
  }
  return hostname
}

/** Parse the stored setup of a cloudflare-token tunnel (hostname + file path). */
export function parseCloudflareTokenConfig(
  creds: Partial<CloudflareTokenCreds> | Record<string, string> | null | undefined,
): CloudflareTokenConfig {
  const hostname = creds?.hostname?.trim()
  const connectorTokenFile = creds?.connectorTokenFile?.trim()
  if (!hostname || !connectorTokenFile) {
    throw new Error(
      "cloudflare-token is not configured: run setup_tunnel_provider with hostname and connectorTokenFile",
    )
  }
  if (!connectorTokenFile.startsWith("/")) {
    throw new Error("cloudflare-token: connectorTokenFile must be an absolute path")
  }
  return { hostname: validateCloudflareTokenHostname(hostname), connectorTokenFile }
}

/**
 * Read the connector token from its owner-only file. The checks happen on the
 * opened descriptor and on its parent directory (no symlink anywhere, regular
 * file owned by this user, mode exactly 0600, one link, directly inside the
 * agentproto home directory, which is a real owner-only directory) and no
 * error message ever carries the contents.
 */
export function readConnectorTokenFile(path: string): string {
  let fd: number | undefined
  try {
    const resolved = resolve(path)
    // Refuse to open a protected host secret (config, credentials, records…)
    // as if it were a connector token file; the dedicated token file itself is
    // an unlisted regular file directly in the home.
    refuseSecretRead(resolved, { allowHomeFile: true })
    const home = resolve(agentprotoHome())
    if (dirname(resolved) !== home) {
      throw new Error("must sit directly in the agentproto home directory")
    }
    // The parent must be the real agentproto home directory, owned by this
    // user and not writable by group or others — no symlinked folder.
    const dirStat = lstatSync(home)
    if (!dirStat.isDirectory()) throw new Error("the agentproto home directory must be a real directory (not a symlink)")
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      throw new Error("the agentproto home directory is not owned by the daemon's user")
    }
    if ((dirStat.mode & 0o022) !== 0) {
      throw new Error("the agentproto home directory is writable by group or others")
    }
    fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) throw new Error("not a regular file")
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error("not owned by the daemon's user")
    }
    if ((st.mode & 0o7777) !== 0o600) throw new Error("mode must be 0600")
    if (st.nlink !== 1) throw new Error("must have exactly one link (no hard link)")
    if (st.size <= 0 || st.size > MAX_TOKEN_FILE_BYTES) throw new Error("empty or too large")
    const raw = readFileSync(fd, "utf8")
    const token = raw.trim()
    if (!TOKEN_RE.test(token)) throw new Error("does not hold a connector token")
    return token
  } catch (err) {
    const reason = err instanceof Error ? err.message : "unreadable"
    throw new Error(`cloudflare-token: connectorTokenFile is invalid (${reason})`)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* noop */
      }
    }
  }
}

async function binaryAvailable(deps: CloudflaredRunnerDeps): Promise<boolean> {
  if (deps.checkBinary) return deps.checkBinary()
  if (deps.spawner) return true
  return cloudflaredOnPath()
}

export function cloudflareTokenTunnelProvider(
  creds: Partial<CloudflareTokenCreds> | Record<string, string> | null | undefined,
  deps: CloudflaredRunnerDeps = {},
): RemoteProvider & TunnelProviderHandle {
  let runner: CloudflaredRunner | null = null
  let stopped = false

  return {
    id: "token",
    slug: CLOUDFLARE_TOKEN_SLUG,
    name: "Cloudflare Connector Token Tunnel",
    version: "builtin",
    description:
      "Cloudflare tunnel created elsewhere and run with its connector token: hostname and an owner-only file holding the token, passed to cloudflared via TUNNEL_TOKEN only.",
    requiresSetup: true,
    capabilities: { ...TOKEN_CAPABILITIES },
    setupFields: TOKEN_SETUP_FIELDS,

    validateSetup(fields: Record<string, string>): void {
      if (currentCallerProof()?.kind !== "operator") {
        throw new Error(
          "operator_proof_required: cloudflare-token can only be configured with the owner's proof",
        )
      }
      const config = parseCloudflareTokenConfig(fields)
      // Validate the token file now too; the value is discarded and never stored.
      readConnectorTokenFile(config.connectorTokenFile)
    },

    async check(): Promise<boolean> {
      try {
        const config = parseCloudflareTokenConfig(creds)
        readConnectorTokenFile(config.connectorTokenFile)
      } catch {
        return false
      }
      return binaryAvailable(deps)
    },

    async start(opts: ProviderStartOptions): Promise<ProviderStartResult> {
      if (runner) throw new Error("cloudflare-token: provider already started")
      const config = parseCloudflareTokenConfig(creds)
      const requested = opts.tunnel?.hostnames?.[0]
      if (requested !== undefined && validateCloudflareTokenHostname(requested) !== config.hostname) {
        throw new Error(
          "cloudflare-token: the tunnel hostname does not match the hostname configured with setup_tunnel_provider",
        )
      }
      // Re-read and re-check at every start: a token file that became
      // unreadable, wider than 0600 or a symlink refuses to start.
      const token = readConnectorTokenFile(config.connectorTokenFile)
      stopped = false
      const inheritedOnSpawn = deps.onSpawn
      const r = new CloudflaredRunner({
        ...deps,
        // The connector gets a closed environment (PATH, HOME, temp, certs and
        // TUNNEL_TOKEN only), never the daemon's own secrets.
        closedEnv: true,
        onSpawn: proc => {
          inheritedOnSpawn?.(proc)
          if (typeof proc.pid === "number" && proc.pid > 0) opts.onSpawnPid?.(proc.pid)
        },
      })
      await r.preflight()
      if (stopped) throw new TunnelStartAbortedError()
      runner = r
      try {
        r.start({
          token,
          // Re-read the token file on every spawn, crash restarts included.
          resolveEnv: () => ({ TUNNEL_TOKEN: readConnectorTokenFile(config.connectorTokenFile) }),
          hostnames: [config.hostname],
          workspace: opts.workspace,
          label: `cloudflare-token-${createHash("sha256").update(config.hostname).digest("hex").slice(0, 12)}`,
          ...(opts.onLog ? { onLog: opts.onLog } : {}),
          ...(opts.onHealth ? { onHealth: opts.onHealth } : {}),
        })
      } catch (err) {
        runner = null
        throw new Error(`cloudflare-token: ${err instanceof Error ? err.message : String(err)}`)
      }
      return {
        publicUrl: `https://${config.hostname}`,
        pid: r.pid,
        hostnames: [config.hostname],
      }
    },

    async stop(): Promise<void> {
      stopped = true
      const r = runner
      runner = null
      if (r) await r.stop()
    },
  }
}
