/**
 * Shared types for pluggable tunnel providers.
 *
 * Extracted here so both `RemoteController` (single-gateway tunnel) and
 * `TunnelRegistry` (multi-tunnel general surface) can share the same
 * provider contract without creating a circular dep.
 *
 * The tunnel family is the FIRST consumer of `@agentproto/provider-kit`:
 * {@link TunnelProviderHandle} extends the kit's generic `AdapterHandle`
 * (slug/name/version/description/requiresSetup/check) with the
 * tunnel-specific `capabilities` + the existing `start`/`stop` lifecycle.
 */

import type { AdapterHandle, SetupField } from "@agentproto/provider-kit"
import type { DeviceLoginPrompt, DeviceLoginState } from "./oidc-device.js"

export interface ProviderStartOptions {
  /** Local target the tunnel forwards to. */
  target: { host: string; port: number }
  /** Workspace path — for log / state files. */
  workspace: string
  /** Called whenever the provider has a status update worth logging. */
  onLog?: (line: string) => void
  /**
   * The tunnel's stable identity + desired hostnames, for providers that
   * own remote state (e.g. `cloudflare-managed`). Ignored by the others.
   */
  tunnel?: TunnelIdentity
  /** Health updates from providers that monitor themselves. */
  onHealth?: (health: TunnelHealth) => void
  /**
   * Called by a self-supervising provider each time it spawns a connector
   * process (initial spawn and crash restarts), so the registry can record
   * the live pid and its identity right away.
   */
  onSpawnPid?: (pid: number) => void
}

/** Stable identity of a registry tunnel, as seen by a stateful provider. */
export interface TunnelIdentity {
  /** Survives daemon restarts — the registry passes `name ?? id`. */
  key: string
  /** Hostnames routed to the tunnel, primary first. */
  hostnames: string[]
  /**
   * Provider-side tunnel id stored on the descriptor, when one exists. Lets a
   * provider tell a never-provisioned local record from one with remote state.
   */
  tunnelId?: string
  /**
   * Hostname root asked of a provisioning service (`cloudflare-provisioned`),
   * e.g. `agentproto.cloud`. Unset = the service's default for the caller.
   */
  root?: string
  /**
   * Upper bound, in seconds, of how long the provisioning service may keep
   * this tunnel's reservation without a new PUT (`cloudflare-provisioned`).
   * Sent on every PUT of the tunnel. A service that honours it expires the
   * reservation by itself when the daemon can no longer reach it to DELETE.
   * Unset = the service's own default.
   */
  leaseSeconds?: number
}

export type TunnelHealthState = "active" | "degraded" | "error"

/** Live health of a self-monitoring tunnel (surfaced in `tunnel_status`). */
export interface TunnelHealth {
  state: TunnelHealthState
  reason?: string
  checkedAt: string
  /** Per-hostname probe result (all hostnames during a swap overlap). */
  hostnames?: Array<{ hostname: string; ok: boolean; reason?: string }>
}

/** One connector the provider's edge currently has attached to a tunnel. */
export interface TunnelConnector {
  /** Provider-side connector id. */
  id: string
  /** Public IP the connector reaches the edge from, when the provider says. */
  originIp?: string
  /** ISO time the connector registered, when the provider says. */
  startedAt?: string
}

export interface ProviderStartResult {
  publicUrl: string
  pid: number | null
  /** Provider-side tunnel id, when the provider created/looked one up. */
  tunnelId?: string
  /**
   * Hostnames actually routed, primary first — set when the provider (or a
   * remote provisioner) decides them rather than the caller.
   */
  hostnames?: string[]
  /**
   * `publicUrl` has not answered yet. The provider keeps checking and reports
   * the outcome through `onHealth`: `active` once it answers, `error` if it
   * gives up. Until then the tunnel is `starting`, not `active`.
   */
  unanswered?: boolean
}

/**
 * A pluggable tunnel provider.
 *
 * `start` returns the public URL once the upstream tunnel is ready.
 * `stop` is idempotent — calling it twice or on an already-dead child
 * must not throw.
 *
 * Providers that own remote state may also implement the optional
 * `destroy` (delete everything they created) and `addHostname` /
 * `removeHostname` (hostname swap with overlap). All three work whether or
 * not the tunnel is currently running.
 */
export interface RemoteProvider {
  readonly id: string
  start(opts: ProviderStartOptions): Promise<ProviderStartResult>
  stop(): Promise<void>
  destroy?(tunnel: TunnelIdentity): Promise<void>
  addHostname?(tunnel: TunnelIdentity, hostname: string): Promise<void>
  removeHostname?(tunnel: TunnelIdentity, hostname: string): Promise<void>
  /**
   * The connectors the edge currently has for this tunnel, through the
   * provider's API. More than one = the hostname is split across processes
   * (a certain ingress conflict). Absent = the provider cannot tell. Works
   * whether or not this daemon's connector is running; throws on API failure.
   */
  connectors?(tunnel: TunnelIdentity): Promise<TunnelConnector[]>
}

/**
 * Thrown by `RemoteProvider.start()` when `stop()` landed while the start
 * was still in flight and the provider already cleaned up its own process.
 * This is an abort, not a failure: the registry settles the tunnel as
 * `stopped` (so `autostart` relaunches it on the next boot) rather than
 * `error`. Matched with `instanceof`, never by message.
 */
export class TunnelStartAbortedError extends Error {
  constructor(message = "tunnel stopped during startup") {
    super(message)
    this.name = "TunnelStartAbortedError"
  }
}

/**
 * Declared capabilities of a tunnel provider — pure metadata, surfaced in
 * the adapter listing (`list_tunnel_adapters`). Never carries secrets.
 */
export interface TunnelProviderCapabilities {
  /** Public URL is stable across restarts (fixed hostname). */
  stableUrl: boolean
  /** Supports autostart on daemon boot. */
  autostart: boolean
  /** Supports custom domains (not just *.trycloudflare.com). */
  customDomain: boolean
  /** Requires credentials (API token, tunnel creds file, …). */
  requiresAuth: boolean
  /** Can list/inspect live tunnels via an external API. */
  hasApi: boolean
}

/**
 * A tunnel provider as an adapter-kit handle. Rides on the kit's generic
 * {@link AdapterHandle} (slug/name/version/description/requiresSetup/check)
 * and adds the tunnel-specific `capabilities` plus the concrete `start`/
 * `stop` lifecycle the {@link RemoteProvider}/`TunnelRegistry` path already
 * drives. Quick/named providers satisfy `RemoteProvider & TunnelProviderHandle`
 * so the registry keeps working unchanged while the kit can list them.
 */
export interface TunnelProviderHandle extends AdapterHandle {
  readonly capabilities: TunnelProviderCapabilities
  /**
   * Credential fields this provider accepts via `setup_tunnel_provider`.
   * Each handle self-declares its own creds schema so the setup tool can
   * union them across built-in AND third-party providers with no central
   * field table. Omit (or empty) when the provider needs no credentials
   * (e.g. cloudflare-quick).
   */
  readonly setupFields?: readonly SetupField[]
  start(opts: ProviderStartOptions): Promise<ProviderStartResult>
  stop(): Promise<void>
  /** Optional: see {@link RemoteProvider.connectors}. */
  connectors?(tunnel: TunnelIdentity): Promise<TunnelConnector[]>
  /**
   * Optional: validate this provider's stored setup fields before they are
   * persisted (throw with a message naming the bad field, never a value).
   */
  validateSetup?(fields: Record<string, string>): void
  /**
   * Optional: interactive user login (OIDC device flow) for providers that
   * act on behalf of a user against a remote service (`tunnel_login`).
   */
  readonly auth?: {
    begin(): Promise<DeviceLoginPrompt>
    state(): Promise<DeviceLoginState>
    logout(): Promise<void>
  }
}
