/**
 * Shared tunnel descriptor, input and registry option types. Extracted from
 * registry.ts so the token lifecycle helpers can share the same shapes
 * without growing the registry file past its frozen line budget.
 */

import type { RemoteProvider, TunnelHealth } from "../remote-providers/types.js"
import type { TunnelCreds } from "../remote-providers/registry.js"
import type { LinkGuard } from "../remote-providers/link-guard.js"
import type { IdentityRetryHandle, ProcessInfoReader } from "./process-identity.js"
import type { BootRetryOptions } from "./boot-retry.js"

export type TunnelStatus = "starting" | "active" | "stopped" | "error"

/**
 * Provider identifier — an open set of slugs (built-in `cloudflare-quick` /
 * `cloudflare-named` / `ngrok`, legacy short names `quick` / `named`, or any
 * third-party `@scope/agentproto-adapter-<slug>`). Normalized to a canonical
 * slug only at resolve time, so persisted descriptors keep their original
 * value and need no migration.
 */
export type TunnelProvider = string

export interface TunnelDescriptor {
  id: string
  /** Optional user-friendly slug. Accepts id-or-name in stop/status calls. */
  name?: string
  /** Free-text label surfaced in list / CLI table. */
  label?: string
  provider: TunnelProvider
  targetHost: string
  targetPort: number
  publicUrl: string
  status: TunnelStatus
  pid: number | null
  /**
   * Opaque hash of the active connector's command line and OS start time,
   * persisted so boot verifies a reused pid still belongs to this tunnel
   * before adopting or signalling it. Never carries the raw command line.
   */
  pidIdentity?: string
  createdAt: string
  stoppedAt?: string
  lastError?: string
  /**
   * ISO time of the next scheduled autostart retry after a transient boot
   * failure (`status` stays `"error"` while a retry is pending). Cleared
   * when the retry succeeds, is cancelled (stop/delete/manual start/shutdown)
   * or exhausts its attempts.
   */
  retryAt?: string
  /** Consecutive failed autostart attempts so far while a retry is pending. */
  retryAttempt?: number
  /**
   * Whether the tunnel is relaunched on daemon boot (see `restoreOnBoot`).
   * Unset defaults to the provider's `capabilities.autostart` for keyed-off
   * stable providers (so stable named/provisioned/managed tunnels come back
   * by default); explicit `false` opts out. Quick/ephemeral-URL tunnels are
   * never default-autostarted (a relaunch gets a fresh random URL).
   */
  autostart?: boolean
  /**
   * `cloudflare-token` only: set when the owner stopped the tunnel through
   * `stop`, so a later boot keeps it stopped until it is explicitly started
   * again. Other providers never carry it.
   */
  stoppedByOwner?: boolean
  // ── named-provider fields (unset for quick) ──────────────────────
  /** Stable public hostname routed to this tunnel. */
  hostname?: string
  /** Cloudflare tunnel id or name (the `run` target). */
  tunnelId?: string
  /** Path to the tunnel credentials JSON (defaults under ~/.cloudflared). */
  credentialsFile?: string
  // ── managed-provider fields (cloudflare-managed) ─────────────────
  /**
   * Every hostname routed to the tunnel, primary (`hostname`) first. More
   * than one only during a hostname swap's overlap window — the old one
   * stays live until `removeHostname` retires it.
   */
  hostnames?: string[]
  /**
   * Live health from a self-monitoring provider: `active` (public hostname
   * answers from the app), `degraded` (edge 5xx / unreachable / cloudflared
   * restarting) or `error` (cloudflared crash-looping), with a `reason`.
   * Unset while stopped and for providers that don't monitor themselves.
   */
  health?: TunnelHealth
  /**
   * `ingress` designates this tunnel as the public address of the daemon's
   * push entry: webhooks are pointed at it, and only at it. With no tunnel
   * carrying the role, the active tunnels to the daemon's port are the
   * candidates, and several of them is an ambiguity (readiness says so).
   */
  role?: "ingress"
  // ── access guard fields (see link-guard.ts) ──────────────────────
  /**
   * `"private"` (default, including on descriptors persisted before this
   * field existed) puts a signed-link guard in front of the target before
   * handing it to the provider — `publicUrl` alone is a dead end without a
   * valid `?t=` token or cookie. `"public"` is the explicit opt-out: the
   * provider forwards straight to the target, exactly like every tunnel
   * before this field existed.
   */
  access?: "private" | "public"
  /** The raw `ttl` the tunnel was created with (e.g. "24h"), echoed back —
   *  informational only; `expiresAt` is the enforced value. Unset for
   *  `access: "public"` (no guard, no expiry). */
  ttl?: string
  /** ISO timestamp the current signed link stops working at. Unset for
   *  `access: "public"`. Refreshed by `revoke()`. */
  expiresAt?: string
  /**
   * The link to actually hand to a human: `publicUrl` with the current
   * guard token baked in (`?t=…`) for `access: "private"`, or identical to
   * `publicUrl` for `access: "public"`. Always read this, never
   * `publicUrl` alone, when you need something a browser can open.
   */
  url?: string
  /**
   * Caller-chosen stable identity (the provider contract's `key`), set only through
   * {@link TunnelRegistry.ensureKeyed}. When present it is the key handed to
   * stateful providers instead of `name-<id prefix>`, so a re-ensure or a
   * daemon boot reuses the SAME remote tunnel. At most one descriptor per key.
   */
  key?: string
  /** Keyed tunnels only: who the tunnel belongs to, so its owner finds it
   *  again without parsing the (derived, lossy) key. */
  owner?: TunnelOwner
  /** Keyed tunnels only: the hostname the caller requested (normalized), kept
   *  apart from `hostname` because a provider may assign another name. */
  hostnameRequest?: string
  /**
   * `cloudflare-provisioned` only: the hostname root asked of the
   * provisioning service (e.g. `agentproto.cloud`), normalized. Unset = the
   * service picks (the API key's root, else its default). Replayed on every
   * start so a restart stays on the same root.
   */
  root?: string
  /** Set only for `access: "public"` — surfaced back to the caller (and
   *  logged) since skipping the guard is the one choice here with real
   *  blast radius if picked by habit instead of intent. */
  warning?: string
}

/** The app service a keyed tunnel was created for (AIP-53 `expose`). */
export interface TunnelOwner {
  appId: string
  service: string
}

export interface TunnelEntry {
  desc: TunnelDescriptor
  provider: RemoteProvider
  guard?: LinkGuard
  /**
   * PID read from a persisted `active`/`starting` descriptor before
   * `loadFromDisk` ghosts it. If the process is still alive at boot (the
   * daemon crashed or was killed without stopping its child), restore/start
   * adopts it instead of spawning a second cloudflared.
   */
  orphanPid?: number
  /** Persisted process fingerprint belonging to `orphanPid`. */
  orphanIdentity?: string
  /** Credential values scrubbed from provider log lines / errors. */
  secrets?: string[]
  /** Pending boot autostart retry timer (if any) and its identity token. */
  bootRetry?: ReturnType<typeof setTimeout>
  generation?: number
  deleting?: boolean
  /** Pending retry for this start's process identity. */
  identityRetry?: IdentityRetryHandle
  /** Live pid from a previous run that could not be identified (may still be up). */
  unidentifiedLivePid?: number
  /** cloudflare-token: descriptor state was moved to error by a health report. */
  healthError?: boolean
  /** cloudflare-token: the last stop was not confirmed; verify exit before clearing pid. */
  tokenStopUnconfirmed?: boolean
}

export interface CreateTunnelInput {
  targetPort: number
  /** See `TunnelDescriptor.role`. */
  role?: "ingress"
  provider?: TunnelProvider
  name?: string
  label?: string
  targetHost?: string
  /** Relaunch this tunnel on daemon boot. Defaults to the provider's
   *  `capabilities.autostart` for stable providers; `false` opts out. */
  autostart?: boolean
  // ── required when provider === "named" ───────────────────────────
  /** Stable public hostname (e.g. app.example.com). */
  hostname?: string
  /** Cloudflare tunnel id or name to `run`. */
  tunnelId?: string
  /** Path to the credentials JSON (defaults to ~/.cloudflared/<tunnelId>.json). */
  credentialsFile?: string
  /**
   * Explicit opt-out of the access guard — the tunnel forwards straight to
   * the target, exactly like every tunnel before the guard existed. Default
   * false: every tunnel is private-by-default (signed link, TTL, instant
   * revoke) unless this is set.
   */
  public?: boolean
  /** TTL for the signed link, e.g. "1h" / "24h" / "7d" (default "24h", see
   *  `parseTtlMs`). Ignored when `public` is set — a public tunnel has no
   *  guard and so no expiry of its own. */
  ttl?: string
  /** Stable identity, see {@link TunnelDescriptor.key}. Use `ensureKeyed`;
   *  `create` refuses a key that is already registered. */
  key?: string
  /** Keyed tunnels only, see {@link TunnelDescriptor.owner}. */
  owner?: TunnelOwner
  /** `cloudflare-provisioned` only, see {@link TunnelDescriptor.root}. */
  root?: string
}

export interface TunnelRegistryOptions {
  /** Absolute path for persistence file. Defaults to ~/.agentproto/tunnels.json */
  persistPath?: string
  /** Absolute path to workspace — used as scratch dir for provider config files. */
  workspace?: string
  /** Hook for surfacing provider log lines. */
  onLog?: (line: string) => void
  /**
   * Read stored credentials for a provider slug. Lets the lifecycle build a
   * provider that keeps its secrets in the creds store (e.g. ngrok's authtoken,
   * or any third-party provider) rather than on the descriptor. Injected by the
   * daemon (index.ts); descriptor-carried config (named's hostname/tunnelId)
   * still takes precedence.
   */
  readCreds?: (slug: string) => Promise<TunnelCreds | null>
  /**
   * The daemon's own gateway. A `public` tunnel (no access guard) to this
   * port is refused while `isProtected()` is false: the gateway only
   * demands its bearer on non-local requests in bearer mode
   * (`remote_enable` / static `auth`), so such a tunnel would publish
   * sessions, MCP and commands to anyone with the URL.
   */
  gatewayGuard?: { port: number; isProtected: () => boolean; fixedBearerActive?: () => boolean }
  /** Process liveness probe (tests). Defaults to `process.kill(pid, 0)`. */
  isProcessAlive?: (pid: number) => boolean
  /** Process-identity probe (tests only); overrides the fingerprint check. */
  isConnectorProcess?: (pid: number, provider: string) => boolean
  /** Process fingerprint reader (tests); defaults to cmdline+start-time hash. */
  readProcessFingerprint?: (pid: number) => string | null
  /** Process-info reader (tests) feeding the process fingerprint. */
  readProcessInfo?: ProcessInfoReader
  /** Retry timer seam (tests). Defaults to an unref'd timer. */
  after?: (ms: number, fn: () => void) => () => void
  /** Clock seam for the identity retry window (tests). Defaults to `Date.now`. */
  now?: () => number
  /** Signal seam (tests). Defaults to `process.kill(pid, signal)`. */
  killProcess?: (pid: number, signal?: NodeJS.Signals) => void
  /** Boot autostart retry policy (delays, attempts, provisioned spacing). */
  bootRetry?: BootRetryOptions
  /**
   * Upper bound for a cloudflare-token stop/orphan-exit wait (default 5 s,
   * above the provider's 3 s SIGTERM→SIGKILL grace). Past it the stop is not
   * confirmed, the pid is kept and the queue is freed.
   */
  transitionTimeoutMs?: number
  /**
   * Upper bound for a cloudflare-token provider start (default 8 s, above
   * the 3 s cloudflared --version preflight). A start that resolves after
   * this bound is still tracked and stopped.
   */
  startTimeoutMs?: number
}

