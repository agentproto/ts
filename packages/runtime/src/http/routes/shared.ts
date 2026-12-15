import { type SentinelStore } from "@agentproto/sentinel"
import { type SentinelProviderHandle } from "@agentproto/sentinel"
import { type SentinelPublicUrl, type SentinelRoutingDeps } from "@agentproto/sentinel"
import { type SentinelInboundDeps } from "@agentproto/sentinel"
import type { CancelTombstoneStore } from "@agentproto/sentinel"
import type { SentinelDeliveryStatus } from "@agentproto/sentinel"

/** Deps for the `/sentinels/*` HTTP routes — the same shape
 *  `registerSentinelTools` closes over, minus `defaultSessionId` (an HTTP
 *  caller has no implicit calling-session identity; `sessionId` is always
 *  required in the request body). */
export interface SentinelHttpDeps {
  store: SentinelStore
  resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  isSessionAlive: (sessionId: string) => boolean
  activeIntervalMs?: number
  /** Persisted remote-cancel store (the runtime's `cancelTombstones`). */
  tombstones?: CancelTombstoneStore
  /** Per-sentinel webhook delivery health for `GET /sentinels`. */
  deliveryStatus?: (sentinelId: string) => SentinelDeliveryStatus | undefined
  /** Enables `POST /inbound/sentinel-<hookKey>` (push providers). Without it
   *  that path falls through to the ordinary inbound-endpoint lookup. */
  runtime?: SentinelInboundDeps["runtime"]
  /** Shadow signal routing: stamps `POST /sentinels` decisions and backs
   *  `GET /sentinels/routes[/explain]`. Never changes the provider used. */
  routing?: SentinelRoutingDeps
  /** Public-URL source, for replaying the legacy choice in `explain`. */
  publicUrl?: () => SentinelPublicUrl | undefined
}
/**
 * Set by the tunnel server on every forwarded `http_request`. It is "1"
 * for a host-scoped pairing and "0" for other channels. See
 * `buildDaemonTunnelServerOptions`'s `pairingScope` in
 * `packages/cli/src/util/tunnel-serve.ts`. `httpInjectHeaders` overrides any
 * same-named header the ORIGINAL caller's frame carried, so this can never be
 * spoofed by whoever dials in over a pairing — only the daemon's own
 * server-side scope decision at serve time ever sets it.
 *
 * Deliberately NOT paired with an `isLoopback` bypass the way most other
 * routes are: every `http_request` a tunnel forwards to THIS server lands as
 * a loopback socket (the daemon dialing its own gateway via `fetch`), so
 * `isLoopback` is true for ALL forwarded traffic — host-scoped or not — and
 * cannot distinguish them. `handleDeviceInference` checks this header alone.
 */
export const HOST_SCOPE_HEADER = "x-agentproto-host-scope"

/** Authenticated fingerprint of the installed pairing channel. The tunnel
 * overwrites any caller value, including on channels without a fingerprint. */
export const PAIRING_FINGERPRINT_HEADER = "x-agentproto-pairing-fingerprint"
