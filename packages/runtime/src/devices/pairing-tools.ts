/**
 * MCP tools that drive the pairing registry — the daemon's "let a client pair
 * with me over an untrusted rendezvous" surface (design: DESIGN §6).
 *
 * Three tools, mirroring the CLI verbs:
 *
 *   pair_offer    : mint a one-time offer + start dialing the rendezvous;
 *                   returns the `agentproto://pair?…` URL, fingerprint, expiry.
 *   pair_list     : list persisted pairings (name, fingerprint, lastSeen).
 *   pair_pending  : list pairings whose handshake succeeded but which are
 *                   waiting for the operator's confirmation.
 *   pair_confirm  : promote a pending pairing into pairings.json.
 *   pair_decline  : drop a pending pairing.
 *   pair_revoke   : drop a pairing by fingerprint or name; stops its rendezvous
 *                   connections so it can no longer reconnect.
 *
 * Registered beside `remote_*` (remote-tools.ts) — same closure-rebind pattern;
 * the registry singleton lives on the gateway.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { PairingRegistry } from "./pairing-registry.js"

export interface RegisterPairingToolsOptions {
  registry: PairingRegistry
}

function text(value: string | object): {
  content: Array<{ type: "text"; text: string }>
} {
  return {
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value),
      },
    ],
  }
}

export function registerPairingTools(
  server: McpServer,
  opts: RegisterPairingToolsOptions,
): void {
  const { registry } = opts

  server.tool(
    "pair_offer",
    "Mint a one-time pairing offer and start listening for a client on the " +
      "rendezvous broker. Returns an `agentproto://pair?…` offer URL (share it / " +
      "render it as a QR), the daemon's identity fingerprint, and the offer " +
      "expiry. The URL is the bootstrap secret — it carries the daemon's public " +
      "keys (MITM-proof against the broker) and a short-lived single-use token. " +
      "The client runs `agentproto pair accept \"<url>\"`.",
    {
      ttlMinutes: z
        .number()
        .int()
        .min(1)
        .max(1440)
        .optional()
        .describe("Offer time-to-live in minutes (default 10)."),
      rendezvous: z
        .string()
        .optional()
        .describe(
          "Rendezvous WS URL to route through (ws:// or wss://). Defaults to " +
            "`pairing.rendezvous` from config.json, or the hosted broker " +
            "(wss://rdv.agentproto.sh/v1) when neither is set. The response's " +
            "`rendezvousIsHostedDefault` flags when that fallback applied.",
        ),
      host: z
        .boolean()
        .optional()
        .describe(
          "Mint a HOST-scoped offer: the accepting side may register this " +
            "daemon as a driveable host (`devices add`), not just remote-control " +
            "it. Default false (plain remote-control offer).",
        ),
    },
    async ({ ttlMinutes, rendezvous, host }) => {
      const offer = await registry.createOffer({
        ...(ttlMinutes ? { ttlMs: ttlMinutes * 60_000 } : {}),
        ...(rendezvous ? { rendezvousUrl: rendezvous } : {}),
        ...(host ? { scope: "host" } : {}),
      })
      return text({
        url: offer.url,
        fingerprint: offer.fingerprint,
        rendezvous: offer.rendezvousUrl,
        rendezvousIsHostedDefault: offer.rendezvousIsHostedDefault,
        expiresAt: new Date(offer.exp * 1000).toISOString(),
        ...(offer.scope ? { scope: offer.scope } : {}),
      })
    },
  )

  server.tool(
    "pair_list",
    "List clients paired with this daemon: name, fingerprint, when first paired, " +
      "and last seen. Read-only.",
    {},
    async () => {
      const pairings = await registry.list()
      return text({
        pairings: pairings.map(p => ({
          name: p.name,
          fingerprint: p.fingerprint,
          createdAt: p.createdAt,
          lastSeen: p.lastSeen,
          rendezvous: p.rendezvousUrl,
          ...(p.legacy ? { legacy: true } : {}),
          ...(p.scope ? { scope: p.scope } : {}),
        })),
      })
    },
  )

  server.tool(
    "pair_pending",
    "List pairings waiting for operator confirmation: a client completed the " +
      "handshake, but nothing is persisted and it can drive nothing until you " +
      "confirm it. Each row carries the short code shown on the client's screen; " +
      "compare it before confirming. Confirm with the short code or the full " +
      "fingerprint, never the client-supplied name.",
    {},
    async () => {
      const pending = await registry.listPending()
      return text({ pending })
    },
  )

  server.tool(
    "pair_confirm",
    "Promote a pending pairing into pairings.json and start serving it. Pass " +
      "the short code or the full fingerprint from `pair_pending`. The " +
      "client-supplied name is never accepted. Confirm only when the short " +
      "code matches the one on the client's screen; an ambiguous code promotes " +
      "nothing.",
    {
      target: z
        .string()
        .describe(
          "The pending pairing's short code or full fingerprint (see pair_pending). Never the client name.",
        ),
    },
    async ({ target }) => {
      const result = await registry.confirmPending(target)
      return text(
        result.ok
          ? { ok: true, confirmed: target }
          : { ok: false, reason: result.reason, message: result.message },
      )
    },
  )

  server.tool(
    "pair_decline",
    "Drop a pending pairing without persisting it. Pass the short code or the " +
      "full fingerprint from `pair_pending`. The client-supplied name is never " +
      "accepted. An ambiguous code drops nothing.",
    {
      target: z
        .string()
        .describe(
          "The pending pairing's short code or full fingerprint (see pair_pending). Never the client name.",
        ),
    },
    async ({ target }) => {
      const result = await registry.declinePending(target)
      return text(
        result.ok
          ? { ok: true, declined: target }
          : { ok: false, reason: result.reason, message: result.message },
      )
    },
  )

  server.tool(
    "pair_revoke",
    "Revoke a pairing by fingerprint or name. Drops its rendezvous connections " +
      "so the client can no longer reconnect, and removes it from pairings.json.",
    {
      target: z
        .string()
        .describe("The pairing's fingerprint or name (see pair_list)."),
      force: z
        .boolean()
        .optional()
        .describe(
          "Delete outright: keep no tombstone (by default one answers the client " +
            "`pairing_revoked` for ~2 weeks and keeps its rendezvous connections), and " +
            "drop the tombstone of an already revoked pairing matching `target`.",
        ),
    },
    async ({ target, force }) => {
      const revoked = await registry.revoke(target, force ? { force: true } : undefined)
      return text(
        revoked
          ? { ok: true, revoked: target, ...(force ? { force: true } : {}) }
          : { ok: false, message: `no pairing matched "${target}"` },
      )
    },
  )
}
