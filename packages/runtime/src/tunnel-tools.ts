/**
 * MCP tools that expose the TunnelRegistry to agents connected to the
 * daemon. Lets a remote operator create, list, stop, and inspect
 * public tunnels for any local port without touching the terminal.
 *
 * Tools:
 *   tunnel_create    spawn a public URL for a local port (private by
 *                    default — see link-guard.ts — public:true opts out)
 *   tunnel_list      browse active + historical tunnels
 *   tunnel_stop      SIGTERM the tunnel provider, tear down its guard, mark stopped
 *   tunnel_delete    stop + delete the provider's remote state (managed
 *                    tunnel, DNS) + forget the descriptor
 *   tunnel_add_hostname / tunnel_remove_hostname
 *                    hostname swap with overlap (cloudflare-managed)
 *   tunnel_revoke    instantly invalidate EVERY link of a private tunnel without stopping it
 *   tunnel_link      named, expiring links per tunnel: create | list | revoke one
 *   tunnel_status    read-only descriptor for one tunnel
 *
 * Designed parallel to session-tools.ts — same error-shape, same style.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { TunnelDescriptor, TunnelRegistry } from "./tunnel-registry.js"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"

export interface RegisterTunnelToolsOptions {
  registry: TunnelRegistry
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

function errText(
  toolName: string,
  err: unknown,
): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return {
    content: [
      {
        type: "text",
        text: `${toolName}: ${err instanceof Error ? err.message : String(err)}`,
      },
    ],
    isError: true,
  }
}

export function registerTunnelTools(
  server: McpServer,
  opts: RegisterTunnelToolsOptions,
): void {
  const { registry } = opts

  const compactTunnelItem = (t: TunnelDescriptor) => ({
    id: t.id,
    name: t.name,
    label: t.label,
    provider: t.provider,
    targetPort: t.targetPort,
    publicUrl: t.publicUrl,
    // The link to actually hand to a human — `publicUrl` alone is a dead
    // end behind the access guard (`access: "private"`, the default).
    url: t.url,
    access: t.access,
    expiresAt: t.expiresAt,
    warning: t.warning,
    status: t.status,
    health: t.health?.state,
    hostname: t.hostname,
    hostnames: t.hostnames,
    root: t.root,
    createdAt: t.createdAt,
  })

  // ── tunnel_create ──────────────────────────────────────────────
  server.tool(
    "tunnel_create",
    "Spawn a public HTTPS URL for a local port. Built-in backends: " +
      "`cloudflare-quick` (default, alias `quick`) = Cloudflare Quick Tunnel, " +
      "no API key, ephemeral *.trycloudflare.com URL; `cloudflare-named` " +
      "(alias `named`) = a cloudflared tunnel you provisioned once " +
      "(`cloudflared tunnel create` + `route dns`), bound to a STABLE " +
      "hostname — pass `hostname` + `tunnelId`, set `autostart:true` to " +
      "relaunch on boot; `ngrok` = ngrok tunnel (configure its authtoken via " +
      "`setup_tunnel_provider` first); `cloudflare-managed` = the daemon " +
      "CREATES the Cloudflare tunnel, its ingress and a proxied CNAME through " +
      "the Cloudflare API (zones + token refs configured once via " +
      "`setup_tunnel_provider`) — pass `hostname` (e.g. relay.example.com, " +
      "one label under a configured zone unless its maxLabels allows more) " +
      "and usually `autostart:true`; `tunnel_status` then reports `health` " +
      "(active | degraded | error + reason), `tunnel_add_hostname` / " +
      "`tunnel_remove_hostname` swap hostnames with overlap, `tunnel_delete` " +
      "removes the tunnel and its DNS; `cloudflare-provisioned` = a remote " +
      "provisioning service creates the tunnel for you after `tunnel_login` " +
      "(OIDC device flow) — no Cloudflare token on this machine, `hostname` " +
      "optional (the service assigns one). Any installed third-party provider " +
      "(`@scope/agentproto-adapter-<slug>`) also works — see " +
      "`list_tunnel_adapters` for the full set. Returns the TunnelDescriptor " +
      "once ready (typically <10s). Use `tunnel_list` before opening a " +
      "duplicate.\n\n" +
      "PRIVATE BY DEFAULT: unless `public:true` is passed, an access guard " +
      "sits in front of the target before the chosen backend ever sees it — " +
      "the real URL to hand out is the returned `url` (publicUrl + a signed " +
      "`?t=` token), not `publicUrl` alone, which rejects every request " +
      "without that token or the cookie it sets on first use. The link " +
      "expires after `ttl` (default 24h); `tunnel_revoke` invalidates it " +
      "immediately without stopping the tunnel, `tunnel_stop` tears " +
      "everything down. The guard also blocks a dev server's own dangerous " +
      "paths (`/@fs/…`, `*.map` source maps) and tags every response " +
      "`X-Robots-Tag: noindex`. Pass `public:true` only for content that is " +
      "genuinely meant to be public — it skips the guard entirely (no " +
      "token, no TTL, no revoke) and the response carries a `warning` " +
      "field saying so.",
    {
      targetPort: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .describe("Local port to expose publicly (e.g. 3000 for a dev server)."),
      provider: z
        .string()
        .optional()
        .describe(
          "Tunnel provider slug. Built-ins: `cloudflare-quick` (default), " +
            "`cloudflare-named`, `ngrok` (legacy aliases `quick`/`named` " +
            "accepted). Or any installed third-party provider slug — list via " +
            "`list_tunnel_adapters`. `cloudflare-named` requires `hostname` + " +
            "`tunnelId`; `cloudflare-managed` requires `hostname`.",
        ),
      name: z
        .string()
        .optional()
        .describe(
          "Optional friendly slug (e.g. 'vite-preview'). Accepted as an " +
            "alias for the tunnel id in `tunnel_stop` and `tunnel_status`.",
        ),
      label: z
        .string()
        .optional()
        .describe("Free-text label shown in `tunnel_list` output."),
      targetHost: z
        .string()
        .optional()
        .describe(
          "Host the tunnel forwards to. Defaults to `127.0.0.1`. Use " +
            "`localhost` only if the target is explicitly IPv6-bound.",
        ),
      autostart: z
        .boolean()
        .optional()
        .describe(
          "Relaunch this tunnel automatically on daemon boot. Only useful " +
            "for `named` tunnels (a relaunched quick tunnel gets a new URL).",
        ),
      hostname: z
        .string()
        .optional()
        .describe(
          "REQUIRED for `named` and `cloudflare-managed`: the stable public " +
            "hostname routed to the tunnel (e.g. app.example.com).",
        ),
      root: z
        .string()
        .optional()
        .describe(
          "`cloudflare-provisioned` only: the domain the service assigns the " +
            "hostname under, when it serves several (e.g. `agentproto.cloud`). " +
            "Omit for the service's default for your key. Refused by every " +
            "other provider.",
        ),
      tunnelId: z
        .string()
        .optional()
        .describe(
          "REQUIRED for `named`: the cloudflared tunnel id or name to run " +
            "(from `cloudflared tunnel create`).",
        ),
      credentialsFile: z
        .string()
        .optional()
        .describe(
          "Optional for `named`: path to the tunnel credentials JSON. " +
            "Defaults to ~/.cloudflared/<tunnelId>.json.",
        ),
      ttl: z
        .string()
        .optional()
        .describe(
          "How long the signed link stays valid — \"1h\" | \"24h\" | \"7d\" " +
            "(default \"24h\", clamped to [1m, 30d]). Ignored when " +
            "`public:true` (no guard, no expiry). `tunnel_revoke` mints a " +
            "fresh link on a fresh window without waiting this out.",
        ),
      public: z
        .boolean()
        .optional()
        .describe(
          "Explicit opt-out of the access guard — the tunnel is reachable " +
            "by anyone who finds the URL, with no token, no TTL and no " +
            "revoke, exactly like every tunnel before this option existed. " +
            "Default false (private). Only set this for content that is " +
            "already meant to be public.",
        ),
    },
    async input => {
      try {
        const desc = await registry.create({
          targetPort: input.targetPort,
          ...(input.provider ? { provider: input.provider } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.label ? { label: input.label } : {}),
          ...(input.targetHost ? { targetHost: input.targetHost } : {}),
          ...(input.autostart ? { autostart: true } : {}),
          ...(input.hostname ? { hostname: input.hostname } : {}),
          ...(input.root !== undefined ? { root: input.root } : {}),
          ...(input.tunnelId ? { tunnelId: input.tunnelId } : {}),
          ...(input.credentialsFile ? { credentialsFile: input.credentialsFile } : {}),
          ...(input.ttl ? { ttl: input.ttl } : {}),
          ...(input.public ? { public: true } : {}),
        })
        return text(desc)
      } catch (err) {
        return errText("tunnel_create", err)
      }
    },
  )

  // ── tunnel_list ───────────────────────────────────────────────
  const tunnelListSchema = z.object({
    onlyActive: z
      .boolean()
      .optional()
      .describe(
        "When true, return only tunnels with status `starting` or `active`. " +
          "Default false (return all).",
      ),
  })
  type TunnelListInput = z.infer<typeof tunnelListSchema>

  registerBuiltinTool<TunnelListInput, TunnelDescriptor[]>(server, {
    id: "tunnel_list",
    description: "List all tunnels tracked by the daemon — active, stopped, and errored. " +
      "Each entry includes provider, target port, public URL, status, pid, " +
      "and age. Use before `tunnel_create` to avoid spawning duplicates " +
      "for the same port. COMPACT BY DEFAULT: each entry is a slim " +
      "projection (id/name/label/provider/targetPort/publicUrl/status/" +
      "hostname/createdAt); pass `full: true` (or `compact: false`) for " +
      "the complete descriptor (pid, stoppedAt, lastError, targetHost, " +
      "autostart, tunnelId, credentialsFile).",
    inputSchema: tunnelListSchema,
    handler: async (input) => {
      let tunnels = registry.list()
      if (input.onlyActive) {
        tunnels = tunnels.filter(
          t => t.status === "starting" || t.status === "active",
        )
      }
      return tunnels
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactTunnelItem,
        keyOf: t => t.id,
        maxLimit: 200,
        itemKey: "tunnels",
      }),
    ],
  })

  // ── tunnel_stop ────────────────────────────────────────────────
  server.tool(
    "tunnel_stop",
    "Stop an active tunnel — SIGTERM cloudflared, tear down its access " +
      "guard (so the signed link stops working immediately, same as " +
      "`tunnel_revoke`), and mark the tunnel stopped. Accepts either the " +
      "tunnel id or the friendly name set at create time. Idempotent on an " +
      "already-stopped tunnel.",
    {
      tunnelId: z
        .string()
        .min(1)
        .describe(
          "Tunnel id (UUID from `tunnel_create`) or the name slug " +
            "(e.g. 'vite-preview').",
        ),
    },
    async input => {
      try {
        const ok = await registry.stop(input.tunnelId)
        if (!ok) {
          return {
            content: [
              {
                type: "text",
                text: `tunnel_stop: no tunnel "${input.tunnelId}" — use tunnel_list to see current ids`,
              },
            ],
            isError: true,
          }
        }
        return text({ ok, tunnelId: input.tunnelId })
      } catch (err) {
        return errText("tunnel_stop", err)
      }
    },
  )

  // ── tunnel_delete ──────────────────────────────────────────────
  server.tool(
    "tunnel_delete",
    "Stop a tunnel AND delete everything its provider created remotely, " +
      "then forget it. For `cloudflare-managed`: stops cloudflared, deletes " +
      "the engine's own CNAME(s), cleans the tunnel's connections and " +
      "deletes the Cloudflare tunnel — tolerating pieces already gone, and " +
      "never touching a record or tunnel the engine did not create. For " +
      "other providers it is `tunnel_stop` + forget. Irreversible: the " +
      "hostname stops resolving. Use `tunnel_stop` to merely pause.",
    {
      tunnelId: z
        .string()
        .min(1)
        .describe("Tunnel id (UUID from `tunnel_create`) or the name slug."),
    },
    async input => {
      try {
        const ok = await registry.delete(input.tunnelId)
        if (!ok) {
          return {
            content: [
              {
                type: "text",
                text: `tunnel_delete: no tunnel "${input.tunnelId}" — use tunnel_list to see current ids`,
              },
            ],
            isError: true,
          }
        }
        return text({ ok, tunnelId: input.tunnelId, deleted: true })
      } catch (err) {
        return errText("tunnel_delete", err)
      }
    },
  )

  // ── tunnel_add_hostname / tunnel_remove_hostname ───────────────
  const hostnameShape = {
    tunnelId: z
      .string()
      .min(1)
      .describe("Tunnel id (UUID from `tunnel_create`) or the name slug."),
    hostname: z
      .string()
      .min(1)
      .describe("Fully-qualified hostname (e.g. relay.example.com)."),
  }
  server.tool(
    "tunnel_add_hostname",
    "Hostname swap, step 1 (`cloudflare-managed`): route an additional " +
      "hostname — possibly on another configured zone of the same Cloudflare " +
      "account — to the SAME tunnel (ingress rule + proxied CNAME) and make " +
      "it the primary `hostname`/`publicUrl`. Every hostname already routed " +
      "stays live, so consumers can move over without a cut; `tunnel_status` " +
      "lists all of them in `hostnames` with per-hostname health. Retire the " +
      "old one with `tunnel_remove_hostname` once nothing uses it.",
    hostnameShape,
    async input => {
      try {
        return text(await registry.addHostname(input.tunnelId, input.hostname))
      } catch (err) {
        return errText("tunnel_add_hostname", err)
      }
    },
  )
  server.tool(
    "tunnel_remove_hostname",
    "Hostname swap, step 2 (`cloudflare-managed`): stop routing a hostname " +
      "— drops its ingress rule and deletes the engine's own CNAME for it. " +
      "Refuses to remove the tunnel's last hostname (use `tunnel_delete`).",
    hostnameShape,
    async input => {
      try {
        return text(await registry.removeHostname(input.tunnelId, input.hostname))
      } catch (err) {
        return errText("tunnel_remove_hostname", err)
      }
    },
  )

  // ── tunnel_revoke ──────────────────────────────────────────────
  server.tool(
    "tunnel_revoke",
    "Instantly invalidate every link/cookie issued so far for a private " +
      "tunnel, WITHOUT stopping the tunnel itself — rotates the access " +
      "guard's signing secret and returns a fresh signed `url` on a fresh " +
      "TTL window. Use this when a link leaked, or just to mint a new one " +
      "before the old one expires. Errors for a tunnel created with " +
      "`public:true` (no guard to revoke) or one that isn't active — use " +
      "`tunnel_stop` to tear the tunnel down instead.",
    {
      tunnelId: z
        .string()
        .min(1)
        .describe(
          "Tunnel id (UUID from `tunnel_create`) or the name slug.",
        ),
    },
    async input => {
      try {
        const desc = registry.revoke(input.tunnelId)
        return text(desc)
      } catch (err) {
        return errText("tunnel_revoke", err)
      }
    },
  )

  // ── tunnel_link ────────────────────────────────────────────────
  server.tool(
    "tunnel_link",
    "Manage the named links of a private tunnel, one by one. `action` is " +
      "`create` (mint a link with an optional `label` and `ttl`; the `url` " +
      "carrying the token is returned ONCE, it is never shown again), `list` " +
      "(id, label, createdAt, expiresAt, status; never the token) or `revoke` " +
      "(cut one link by `link` = its id or label, every other link keeps " +
      "working). A link is an opaque random token: it carries no session or " +
      "caller identity and adds no restriction, whoever holds it gets exactly " +
      "what the tunnel's target serves. Links live in daemon memory and die " +
      "on a daemon restart, like the tunnel's default link. `tunnel_revoke` " +
      "still invalidates every link at once. Errors for a `public:true` tunnel.",
    {
      tunnelId: z.string().min(1).describe("Tunnel id (UUID from `tunnel_create`) or the name slug."),
      action: z.enum(["create", "list", "revoke"]).describe("What to do with the tunnel's links."),
      label: z
        .string()
        .optional()
        .describe("`create`: name for the link (1-64 chars, unique among active links)."),
      ttl: z
        .string()
        .optional()
        .describe('`create`: lifetime of this link, "1h" | "24h" | "7d" (default: the tunnel\'s ttl, clamped to [1m, 30d]).'),
      link: z.string().optional().describe("`revoke`: id or label of the link to revoke."),
    },
    async input => {
      try {
        if (input.action === "create") {
          return text(
            registry.createLink(input.tunnelId, {
              ...(input.label !== undefined ? { label: input.label } : {}),
              ...(input.ttl ? { ttl: input.ttl } : {}),
            }),
          )
        }
        if (input.action === "list") {
          return text({ links: registry.listLinks(input.tunnelId) })
        }
        if (!input.link) throw new Error("`link` (id or label) is required to revoke")
        return text(registry.revokeLink(input.tunnelId, input.link))
      } catch (err) {
        return errText("tunnel_link", err)
      }
    },
  )

  // ── tunnel_status ──────────────────────────────────────────────
  server.tool(
    "tunnel_status",
    "Return the current descriptor for one tunnel. Accepts either the " +
      "tunnel id or the friendly name set at create time. Self-monitoring " +
      "providers (`cloudflare-managed`) add `health` ({ state: active | " +
      "degraded | error, reason?, checkedAt, hostnames[] }) and, during a " +
      "hostname swap, every routed hostname in `hostnames`.",
    {
      tunnelId: z
        .string()
        .min(1)
        .describe(
          "Tunnel id (UUID from `tunnel_create`) or the name slug.",
        ),
    },
    async input => {
      const desc = registry.findByIdOrName(input.tunnelId)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: `tunnel_status: no tunnel "${input.tunnelId}" — use tunnel_list to see current ids`,
            },
          ],
          isError: true,
        }
      }
      return text(desc)
    },
  )
}
