/**
 * `AGENTPROTO_JOIN` box-side wiring for `agentproto serve` (self-offer, join
 * dial, goodbye) and the daemon's outbound rendezvous dialer. Moved verbatim
 * out of `../serve.ts`.
 */
import {
  clientHandshakeOverSink,
  type FrameSink,
  type E2eFrameSink,
} from "@agentproto/acp/tunnel"
import {
  startClientHandshake,
  encodePairingMessage,
  decodePairingReply,
  parseOfferUrl,
  deriveOfferTokens,
} from "@agentproto/secrets/pairing"
import type { PairingRegistry } from "@agentproto/runtime"
import { dialRendezvous } from "@agentproto/pairing-host"
import { resolveProxyDialOptions } from "../../util/proxy-dial.js"
import { color } from "../serve.js"

const JOIN_DIAL_TIMEOUT_MS = 15_000

const JOIN_HANDSHAKE_TIMEOUT_MS = 15_000

/** How long a leaving box waits for its join daemon to finish the final capture. */
const JOIN_GOODBYE_WAIT_MS = 20_000

/** Cadence of the joined-host ended/retention sweep. */
export const HOST_SWEEP_INTERVAL_MS = 60_000

/** Hard ceiling on the whole goodbye (dial + handshake + wait) at shutdown. */
export const JOIN_GOODBYE_TOTAL_MS = 30_000

/** How long the box's own self-offer needs to live — long enough for the
 *  home daemon's join-token accept loop to finish THIS join's own handshake,
 *  process it, and dial back — not a standing credential. 3 minutes, not
 *  "a moment later": the dial-back is a full second pair/v2 round trip
 *  through the same broker, queued behind the accept loop's own handling of
 *  the join hello, and under real broker latency (or a busy accept loop
 *  mid-`handleJoined` for a prior box) a tight TTL here is exactly how a
 *  legitimate join silently fails to become a device — see
 *  `join-token-registry.ts`'s `JoinTokenRecord.lastJoinError` doc. */
const JOIN_SELF_OFFER_TTL_MS = 180_000

/** Broker upgrade URL for the box's outbound join dial (`side=client`) —
 *  mirrors `pair-transport.ts`'s `rvUrl` / `host-registry.ts`'s `rvUrl`. */
export function joinDialUrl(rendezvousUrl: string, route: string): string {
  const sep = rendezvousUrl.includes("?") ? "&" : "?"
  return `${rendezvousUrl}${sep}side=client&t=${encodeURIComponent(route)}`
}

/** Parse `AGENTPROTO_JOIN_LABELS` (`key=value,key2=value2`) into a plain
 *  string record; malformed/empty entries are dropped rather than failing
 *  the whole join. Absent/empty env → `undefined` (no `labels` sent). */
export function parseJoinLabels(raw: string | undefined): Record<string, string> | undefined {
  if (!raw || !raw.trim()) return undefined
  const labels: Record<string, string> = {}
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=")
    if (eq <= 0) continue
    const key = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (key && value) labels[key] = value
  }
  return Object.keys(labels).length > 0 ? labels : undefined
}

/**
 * `AGENTPROTO_JOIN` boot wiring (SANDBOX-VISIBILITY-JOIN, box side). `token`
 * is a join-token URL minted by some other daemon's `join_token_create` /
 * `agentproto devices join-token create`. This:
 *
 *   1. Mints THIS box's own local, short-TTL, host-scoped offer via the
 *      already-running `pairingRegistry` — exactly what `agentproto pair
 *      offer --host` does, just called in-process instead of from a human's
 *      terminal. `pairingRegistry`'s own (unmodified) offer-park loop starts
 *      immediately and will serve whichever daemon dials it.
 *   2. Dials the join token's route as the CLIENT — the role a browser/CLI
 *      plays consuming a normal offer, NOT `HostRegistry.add`'s role — and
 *      hands the minting daemon a JSON envelope (via the ordinary
 *      `clientName` hello field, no wire changes) carrying THIS box's
 *      self-offer URL plus optional self-reported name/provider/sandboxId/
 *      labels (from `AGENTPROTO_JOIN_NAME`/`_PROVIDER`/`_SANDBOX_ID`/
 *      `_LABELS`, all optional).
 *   3. Closes — this dial is bootstrap-only, a single string handed over.
 *      The minting daemon takes it from there (`join-token-registry.ts`
 *      calls its own `HostRegistry.add` against the offer this just handed
 *      it), which is what actually dials back and completes the host
 *      registration. This box then just answers that second dial through
 *      `pairingRegistry`'s already-started offer/reconnect loop, same as any
 *      other paired daemon — no further box-side code needed.
 *
 * Errors (expired/revoked/malformed token, broker unreachable) are the
 * caller's to log; they must never fail daemon boot.
 */
export async function joinAsBox(token: string, pairingRegistry: PairingRegistry): Promise<JoinHandle> {
  const offer = await parseOfferUrl(token, { now: Date.now() })
  if (offer.scope !== "host") {
    throw new Error("AGENTPROTO_JOIN does not carry a host-scoped join token")
  }

  const selfOffer = await pairingRegistry.createOffer({ scope: "host", ttlMs: JOIN_SELF_OFFER_TTL_MS })
  const selfFingerprint = (await parseOfferUrl(selfOffer.url, { now: Date.now() })).fingerprint

  const labels = parseJoinLabels(process.env.AGENTPROTO_JOIN_LABELS)
  const wrapped = await dialJoinChannel(
    offer,
    JSON.stringify({
      offerUrl: selfOffer.url,
      ...(process.env.AGENTPROTO_JOIN_NAME ? { name: process.env.AGENTPROTO_JOIN_NAME } : {}),
      ...(process.env.AGENTPROTO_JOIN_PROVIDER ? { provider: process.env.AGENTPROTO_JOIN_PROVIDER } : {}),
      ...(process.env.AGENTPROTO_JOIN_SANDBOX_ID ? { sandboxId: process.env.AGENTPROTO_JOIN_SANDBOX_ID } : {}),
      ...(labels ? { labels } : {}),
    }),
  )
  wrapped.close("join complete")
  process.stderr.write(
    `${color.dim}[join] registered with daemon ${offer.fingerprint} via AGENTPROTO_JOIN${color.reset}\n`,
  )

  let saidGoodbye = false
  return {
    async goodbye(): Promise<void> {
      if (saidGoodbye) return
      saidGoodbye = true
      const ch = await dialJoinChannel(offer, JSON.stringify({ goodbye: true, fingerprint: selfFingerprint }))
      // The minting daemon closes once it has captured our final session
      // output; wait for that (bounded), since we're about to exit.
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, JOIN_GOODBYE_WAIT_MS)
        if (typeof timer.unref === "function") timer.unref()
        ch.onClose(() => {
          clearTimeout(timer)
          resolve()
        })
      })
      ch.close("goodbye complete")
      process.stderr.write(`${color.dim}[join] said goodbye to daemon ${offer.fingerprint}${color.reset}\n`)
    },
  }
}

/** Handle for a completed `AGENTPROTO_JOIN` registration. */
export interface JoinHandle {
  /** Ask the daemon we joined to capture our final session output; call once,
   *  just before exiting. Rejects if it can't be reached in time. */
  goodbye(): Promise<void>
}

/** Dial a join token's route as the CLIENT and complete the pair/v2
 *  handshake, carrying `clientName` (the JSON envelope) in the hello. The
 *  caller owns the returned, open channel. */
async function dialJoinChannel(
  offer: Awaited<ReturnType<typeof parseOfferUrl>>,
  clientName: string,
): Promise<E2eFrameSink> {
  const { route, auth } = await deriveOfferTokens(offer.secret)
  const ac = new AbortController()
  const timer = setTimeout(
    () => ac.abort(new Error(`AGENTPROTO_JOIN dial timed out after ${JOIN_DIAL_TIMEOUT_MS}ms`)),
    JOIN_DIAL_TIMEOUT_MS,
  )
  if (typeof timer.unref === "function") timer.unref()
  let raw: FrameSink
  try {
    raw = await daemonDialRendezvous(joinDialUrl(offer.rendezvousUrl, route), ac.signal)
  } finally {
    clearTimeout(timer)
  }

  const started = await startClientHandshake({
    daemonX25519Pub: offer.daemonX25519Pub,
    daemonEd25519Pub: offer.daemonEd25519Pub,
    authToken: auth,
    clientName,
  })
  let peerFingerprint: string | undefined
  const wrapped = await clientHandshakeOverSink(
    raw,
    encodePairingMessage(started.hello),
    async replyBytes => {
      const session = await started.complete(decodePairingReply(replyBytes))
      peerFingerprint = session.peerFingerprint
      return session
    },
    { timeoutMs: JOIN_HANDSHAKE_TIMEOUT_MS },
  )
  if (peerFingerprint !== offer.fingerprint) {
    wrapped.close("fingerprint mismatch")
    throw new Error(
      `AGENTPROTO_JOIN: daemon fingerprint ${peerFingerprint ?? "(none)"} does not match the token's ${offer.fingerprint}`,
    )
  }
  return wrapped
}

/**
 * Dial a rendezvous broker outbound (daemon side) and adapt the socket to a
 * `FrameSink`. Injected into the pairing registry. Honours the registry's abort
 * signal so shutdown tears down an in-flight dial promptly.
 *
 * Routes through `HTTPS_PROXY`/`HTTP_PROXY` (respecting `NO_PROXY`) when
 * configured — see `../util/proxy-dial.js` — so a corporate-proxied,
 * outbound-HTTPS-only network still reaches the broker.
 */
export async function daemonDialRendezvous(
  url: string,
  signal: AbortSignal,
): Promise<FrameSink> {
  const { agent } = resolveProxyDialOptions(url)
  return dialRendezvous(url, signal, agent ? { agent } : {})
}
