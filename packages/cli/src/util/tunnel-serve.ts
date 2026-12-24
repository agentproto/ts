/**
 * Shared daemon-side `createTunnelServer` config.
 *
 * The `serve --connect` reverse tunnel and an E2E *pairing* channel both serve
 * the exact same thing — the daemon's local gateway — over a `FrameSink`. The
 * only differences are the transport (a raw WS vs. a `wrapE2E`-wrapped spliced
 * socket) and a couple of connect-only hooks (`onReconnectSoon`). So the bulk of
 * the `createTunnelServer` options — HTTP/WS forwarding to the gateway, the
 * spawn authorize hook, PTY, the sessions-registry adoption hook — is built once
 * here and spread into both call sites. Pairing then gets the spawn-authorization
 * hook "and all" for free (PLAN deliverable 2), rather than a divergent copy.
 */

import { randomUUID } from "node:crypto"
import WebSocket from "ws"
import { pairingCode } from "@agentproto/pairing-host"
import { operatorCredentialHeaders, ORIGIN_SHAPE, PROXY_FORWARDING_HEADERS } from "@agentproto/runtime/operator-credential"
import {
  DEFAULT_WS_DIAL_TIMEOUT_MS,
  DEFAULT_HTTP_FORWARD_TIMEOUT_MS,
  type TunnelHttpLogEntry,
  type TunnelServerOptions,
} from "@agentproto/acp/tunnel"
import { loadImportedMcps } from "@agentproto/runtime/mcp-imports"
import { HOST_SCOPE_HEADER, PAIRING_FINGERPRINT_HEADER, PUBLIC_BASE_HEADER, signPublicBase, type GatewayHandle } from "@agentproto/runtime"
import { resolvePairPageUrl } from "@agentproto/secrets/pairing"
import type { PtyFactory } from "./pty-factory.js"

/** The `createTunnelServer` options common to `serve --connect` and pairing —
 *  everything except `sink` and the connect-only `onReconnectSoon`. */
export type CommonTunnelServerOptions = Omit<TunnelServerOptions, "sink" | "onReconnectSoon">

export interface BuildTunnelServerOptionsInput {
  gateway: GatewayHandle
  /** Label surfaced in the hello frame + sessions rows. */
  label: string
  /** node-pty factory (or null when unavailable). */
  spawnPty: PtyFactory | null
  /** Capabilities advertised in the hello frame. */
  announcedTools?: readonly string[]
  /**
   * Injected into every forwarded `http_request` (design DESIGN §5): traffic
   * arriving over a peer-authenticated channel enters the daemon's HTTP layer
   * with the gateway's own bearer token, so mutating `/sessions/*` routes (which
   * have no loopback bypass) pass `checkSessionsToken`. Omit for the trusted
   * `serve --connect` host, which drives `/mcp` (loopback-bypassed) and doesn't
   * need it. Set it for a pairing so the whole daemon HTTP surface works.
   */
  injectAuthToken?: string
  /** Prefix for the sessions-registry label of adopted spawns. `serve --connect`
   *  uses "tunnel"; a pairing uses "pair". Default "pair". */
  childLabelPrefix?: string
  /**
   * This channel's own recorded pairing scope (device inference, DEVICES-PLAN
   * item 1) — mirrors `PairingChannelContext.scope`. `"host"` injects an
   * `x-agentproto-host-scope` header onto every forwarded `http_request`, the
   * same way `injectAuthToken` injects `authorization`: the tunnel server
   * overrides any same-named header the frame itself carries, so the far end
   * (whoever dials in over this channel) cannot forge it — only the daemon's
   * OWN scope decision at serve time ever sets it. Gates the device-inference
   * routes (`/device-inference/*` in http-server.ts) so an ordinary
   * remote-control pairing can never reach them, only a host-scoped one.
   * Other tunnels carry the scope header with value "0".
   */
  pairingScope?: "host"
  /** The served pairing's fingerprint, injected as `x-agentproto-pairing-fingerprint`
   *  only when `pairingScope` is `"host"` (otherwise the header is `"-"`). */
  pairingFingerprint?: string
  /**
   * The public base (origin plus path prefix, e.g.
   * `https://<fp>.agentproto.cloud/d/<fp>`) the far end reaches this gateway at.
   * A pairing's traffic arrives on the gateway's loopback socket with
   * `Host: 127.0.0.1` and no forwarding headers (the pair page's service worker
   * strips `/d/<fp>` before it enters the tunnel), so the gateway cannot work
   * the base out itself. Injected like `authorization` as a daemon-signed
   * `PUBLIC_BASE_HEADER`; the tunnel server overrides a same-named frame header,
   * and the gateway ignores any value it did not sign.
   */
  publicBase?: string
  /**
   * Present a paired-device proof, signed on the daemon side, for the traffic of this channel, labelled with
   * this origin (`paired:<short code>`). Only the channel of an ordinary pairing
   * sets it: a `host` pairing and the `serve --connect` tunnel never do, and
   * their traffic stays without proof. The proof is computed for each request at
   * the moment it is sent (it is bound to its method, target and body), HTTP and
   * WebSocket, and read from the operator's file then; a file that cannot be
   * read means the request goes out without it. Whatever proof header the far end
   * put in a frame is dropped by the tunnel server in every case.
   *
   * The daemon reads it as `paired`, never `operator`: it says the call went
   * through this paired device's channel, not that the operator wanted it, and
   * not that the owner is present in person. It never seals rules, never proves
   * an operator identity at launch and never changes the anonymous-operator
   * setting.
   */
  pairedProofOrigin?: string
}

/** Same host and port, whatever the scheme (`ws://h:p` against `http://h:p`). */
function sameOrigin(a: string, b: string): boolean {
  try {
    const x = new URL(a)
    const y = new URL(b)
    const port = (u: URL): string => u.port || (u.protocol === "https:" || u.protocol === "wss:" ? "443" : "80")
    return x.hostname === y.hostname && port(x) === port(y)
  } catch {
    return false
  }
}

/** The origin label of a paired channel: `paired:` and the short code of its fingerprint. */
export function pairedOriginOf(fingerprint: string): string | undefined {
  const label = `paired:${pairingCode(fingerprint).toLowerCase()}`
  return ORIGIN_SHAPE.test(label) ? label : undefined
}

/**
 * Headers to put on a request that goes out signed: the proof, and the removal
 * of the proxy-forwarding family a far end may have sent (the hop to the daemon
 * is a direct loopback hop whatever the far end claims; a leftover would make
 * the daemon treat the request as forwarded and the proof as invalid).
 */
function signedRequestHeaders(origin: string, method: string, url: string, body: Uint8Array | undefined): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const h of PROXY_FORWARDING_HEADERS) out[h] = null
  return { ...out, ...operatorCredentialHeaders({ url, method, body, origin }) }
}

/**
 * Public base of a paired daemon as the pair page serves it: the pair page's
 * origin (`pairing.pairPage`, `{fp}` filled in) plus the service-worker scope
 * `/d/<fp>`. Undefined when the page setting does not resolve.
 */
export function pairingPublicBase(pairPage: string, daemonFingerprint: string): string | undefined {
  try {
    return `${new URL(resolvePairPageUrl(pairPage, daemonFingerprint)).origin}/d/${daemonFingerprint}`
  } catch {
    return undefined
  }
}

/** Set to `all` to log every forwarded request, the quiet ones included. */
export const TUNNEL_HTTP_LOG_ENV = "AGENTPROTO_TUNNEL_HTTP_LOG"

/** A forwarded request at or past this many ms is logged even when it succeeds. */
export const TUNNEL_HTTP_SLOW_MS = 1_000

/**
 * The `[tunnel-http]` line for one forwarded request, or undefined when the
 * request is a quiet one: a GET answered below 400, in full, under
 * `TUNNEL_HTTP_SLOW_MS`. Those are the pair page's polls (`/sessions`,
 * `/permissions`, `/approvals`, a few a minute each) and say nothing about a
 * channel that drops; a failure, a slow or cut-short request and every
 * non-GET still get a line. `AGENTPROTO_TUNNEL_HTTP_LOG=all` logs them all.
 */
export function tunnelHttpLogLine(
  e: TunnelHttpLogEntry,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const quiet = e.method === "GET" && e.status > 0 && e.status < 400 && !e.early && e.durationMs < TUNNEL_HTTP_SLOW_MS
  if (quiet && env[TUNNEL_HTTP_LOG_ENV] !== "all") return undefined
  return `[tunnel-http] ${e.method} ${e.path} status=${e.status} bytes=${e.bytes} ms=${e.durationMs} early=${e.early ? "yes" : "no"}`
}

export function buildDaemonTunnelServerOptions(
  input: BuildTunnelServerOptionsInput,
): CommonTunnelServerOptions {
  const { gateway, label, spawnPty, announcedTools, injectAuthToken, pairingScope, pairingFingerprint, publicBase, pairedProofOrigin } = input
  const childLabelPrefix = input.childLabelPrefix ?? "pair"
  const injectHeaders: Record<string, string> = {
    ...(injectAuthToken ? { authorization: `Bearer ${injectAuthToken}` } : {}),
    [HOST_SCOPE_HEADER]: pairingScope === "host" ? "1" : "0",
    [PAIRING_FINGERPRINT_HEADER]: pairingScope === "host" ? pairingFingerprint ?? "-" : "-",
    ...(publicBase ? { [PUBLIC_BASE_HEADER]: signPublicBase(publicBase) } : {}),
  }

  return {
    label,
    pty: spawnPty !== null,
    ...(spawnPty ? { spawnPty } : {}),
    ...(announcedTools && announcedTools.length ? { tools: announcedTools } : {}),
    // Generic HTTP-relay upstream for `http_request` frames — the daemon's own
    // gateway, where /mcp, /sessions, /events, /permissions live.
    httpUpstream: gateway.url,
    ...(pairedProofOrigin !== undefined
      ? { httpInjectHeaders: (r: { method: string; url: string; body: Uint8Array | undefined }) => ({ ...injectHeaders, ...signedRequestHeaders(pairedProofOrigin, r.method, r.url, r.body) }) }
      : Object.keys(injectHeaders).length > 0
        ? { httpInjectHeaders: injectHeaders }
        : {}),
    httpForwardTimeoutMs: DEFAULT_HTTP_FORWARD_TIMEOUT_MS,
    wsDialTimeoutMs: DEFAULT_WS_DIAL_TIMEOUT_MS,
    httpStreamIdleTimeoutMs: 120_000,
    // One line per forwarded request worth a look (path only, no query): lets
    // an operator see what crossed the channel when it drops, instead of
    // guessing. See `tunnelHttpLogLine` for what is left out.
    onHttpLog: e => {
      const line = tunnelHttpLogLine(e)
      if (line !== undefined) console.log(line)
    },
    // WS forwarding: the daemon dials its local gateway's WS endpoints
    // (/sessions/:id/pty, …) and pipes frames back through the tunnel.
    dialUpstreamWs: async ({ url, protocols, headers, signal }) => {
      // The gateway requires a trusted Origin on WS routes; self-dialing here
      // (no browser in the path) sets a loopback Origin matching the URL.
      const upstreamHeaders: Record<string, string> = {
        ...(headers as Record<string, string> | undefined),
      }
      // Signed only for the daemon's own gateway (same host and port as `gateway.url`), never for a named
      // upstream (an imported service's origin): that one is somebody else's server.
      if (pairedProofOrigin !== undefined && sameOrigin(url, gateway.url)) {
        for (const name of Object.keys(upstreamHeaders)) if (PROXY_FORWARDING_HEADERS.includes(name.toLowerCase())) delete upstreamHeaders[name]
        Object.assign(upstreamHeaders, operatorCredentialHeaders({ url: url.replace(/^ws(s?):/, "http$1:"), method: "GET", origin: pairedProofOrigin }))
      }
      if (!upstreamHeaders["origin"] && !upstreamHeaders["Origin"]) {
        try {
          const u = new URL(url)
          const httpScheme = u.protocol === "wss:" ? "https:" : "http:"
          upstreamHeaders["Origin"] = `${httpScheme}//${u.host}`
        } catch {
          /* malformed url — daemon will reject with a clear error */
        }
      }
      return await new Promise((resolve, reject) => {
        const sock = new WebSocket(url, protocols ? [...protocols] : undefined, {
          headers: upstreamHeaders,
        })
        // Permanent listener: terminating a CONNECTING socket emits an async
        // 'error' after the dial listeners are removed; unhandled it would crash the daemon.
        sock.on("error", () => {})
        const onAbort = (): void => {
          sock.off("open", onceOpen)
          sock.off("error", onceError)
          sock.off("unexpected-response", onceUnexpected)
          try {
            sock.terminate()
          } catch {
            /* already closing */
          }
          reject(signal?.reason instanceof Error ? signal.reason : new Error("ws dial aborted"))
        }
        const detachAbort = (): void => signal?.removeEventListener("abort", onAbort)
        const onceOpen = (): void => {
          detachAbort()
          sock.off("error", onceError)
          sock.off("unexpected-response", onceUnexpected)
          resolve({
            protocol: sock.protocol ?? "",
            send: (data, sendOpts) => {
              sock.send(data, { binary: sendOpts.binary })
            },
            close: (code, reason) => {
              try {
                sock.close(code, reason)
              } catch {
                /* already closed */
              }
            },
            onMessage: handler => {
              sock.on("message", (raw: Buffer, isBinary: boolean) => handler(raw, isBinary))
            },
            onClose: handler => {
              sock.on("close", (code: number, reason: Buffer) =>
                handler(code, reason.toString("utf8")),
              )
            },
            onError: handler => {
              sock.on("error", (err: Error) => handler(err))
            },
          })
        }
        const onceError = (err: Error): void => {
          detachAbort()
          sock.off("open", onceOpen)
          reject(err)
        }
        const onceUnexpected = (_req: unknown, res: { statusCode?: number }): void => {
          detachAbort()
          sock.off("open", onceOpen)
          reject(new Error(`Unexpected server response: ${res.statusCode ?? 0}`))
        }
        if (signal) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener("abort", onAbort, { once: true })
        }
        sock.once("open", onceOpen)
        sock.once("error", onceError)
        sock.once("unexpected-response", onceUnexpected)
      })
    },
    // Resolve a named WS upstream (an import alias) to its origin.
    resolveWsUpstream: async alias => {
      const cfg = await loadImportedMcps()
      const entry = cfg.imports.find(e => e.alias === alias)
      const url = entry?.snapshot.url
      if (!url) return undefined
      try {
        return new URL(url).origin
      } catch {
        return undefined
      }
    },
    // v0 authorize hook: trust the peer-authenticated caller. Per-spawn policy
    // filtering will land alongside policy.toml — same as serve --connect.
    authorize: req => req,
    // Adopt tunnel spawns into the gateway's sessions registry so they show up
    // in /sessions + the CLI TUI alongside locally-originated spawns.
    onChildSpawned: ({ execId, child, request }) => {
      gateway.sessions.register({
        id: execId,
        child,
        workspaceSlug: label,
        command: [request.command, ...request.args].join(" "),
        kind: "agent-cli",
        label: `${childLabelPrefix}: ${request.command.split("/").pop() ?? request.command}`,
      })
    },
  }
}

/** A keepalive ping every 30s over `sink` — used by both serving paths to keep
 *  idle proxied connections from being reaped. Returns a stop fn. */
export function startKeepalive(send: (nonce: string) => void, intervalMs = 30_000): () => void {
  const timer = setInterval(() => {
    try {
      send(randomUUID())
    } catch {
      /* sink closing */
    }
  }, intervalMs)
  if (typeof timer.unref === "function") timer.unref()
  return () => clearInterval(timer)
}
