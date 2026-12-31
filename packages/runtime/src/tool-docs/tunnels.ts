import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `tunnels/tools.ts` (every tool except login), `tunnels/adapters.ts`
 * (`tunnel_login`), `docs/cli/verbs/tunnel.md` (CLI).
 */
export const tunnelsToolDoc = defineToolFamilyDoc({
  family: "tunnels",
  title: "Tunnels: a public HTTPS URL for a local port",
  summary:
    "Expose a local port through a tunnel provider, hand out a signed private link, revoke it, swap hostnames and tear the tunnel down.",
  whenToUse: [
    "Show a local dev server or preview to someone outside this machine.",
    "Give a webhook sender a stable hostname that reaches a local port.",
    "Invalidate a link that leaked, or retire a tunnel.",
  ],
  workflow: [
    "`tunnel_list` first, to avoid a second tunnel for the same port.",
    "`tunnel_create` with `targetPort`; hand out the returned `url` (publicUrl plus a signed token), never `publicUrl` alone. Providers that act on your behalf need `tunnel_login` first; keys are set with `setup_tunnel_provider`.",
    "`tunnel_status` reads one tunnel by id or `name`; `tunnel_revoke` rotates a leaked link; `tunnel_stop` pauses; `tunnel_delete` also removes the provider's remote state.",
    "For a hostname change on `cloudflare-managed`: `tunnel_add_hostname`, move the consumers, then `tunnel_remove_hostname`.",
  ],
  cliCommands: [
    {
      verb: "tunnel",
      command: "agentproto tunnel create --port 5173 --name vite-preview",
      note: "Same as `tunnel_create`; `list`, `stop`, `login`, `add-hostname`, `remove-hostname`, `revoke` and `status` map to the tools of the same name.",
    },
    {
      verb: "tunnel",
      command: "agentproto tunnel start vite-preview",
      note: "Start/restart an existing stopped or errored tunnel in place (`restart` is an alias); never creates a second tunnel or changes its stable URL/provider identity.",
    },
    {
      verb: "tunnel",
      command: "agentproto tunnel purge wa-relay",
      note: "Same as `tunnel_delete` (the CLI `stop` alias `delete` is a plain stop).",
    },
  ],
  seeAlso: ["ap-tunnels", "remote"],
  tools: {
    tunnel_create: {
      effect: "external",
      examples: [
        {
          label: "Private preview link (default)",
          args: { targetPort: 5173, name: "vite-preview", ttl: "24h" },
          outcome: "Returns the TunnelDescriptor with `publicUrl` and `url`; only `url` carries the signed token. A quick tunnel whose name is not published yet comes back `starting`: hand the link out once `tunnel_status` says `active`.",
        },
        {
          label: "Stable hostname through a managed Cloudflare tunnel",
          args: { targetPort: 3040, provider: "cloudflare-managed", hostname: "relay.example.com", autostart: true },
          outcome: "The daemon creates the tunnel, its ingress and the DNS record; `tunnel_status` then reports `health`.",
        },
        {
          label: "Deliberately public",
          args: { targetPort: 8080, public: true },
          outcome: "No access guard: no token, no TTL, no revoke. The descriptor carries a `warning` saying so.",
        },
      ],
      returns: "`id` and `name` (accepted by the other tunnel tools), `url`, `publicUrl`, `access`, `expiresAt`, `status`.",
      pitfalls: [
        "`cloudflare-named` requires `hostname` and `tunnelId`; `cloudflare-managed` requires `hostname`; `root` is for `cloudflare-provisioned` only. `cloudflare-token` requires `setup_tunnel_provider` with `hostname` and `connectorTokenFile` (owner-only 0600 file directly inside the agentproto home, owner proof), requires the owner proof to create/start, `public: true` explicitly, the configured hostname and the daemon's own loopback port only, and refuses to start unless the daemon's fixed bearer token is active; Cloudflare's ingress must target this daemon over http only. `role: \"ingress\"` marks the one tunnel webhooks are pointed at; two connectors on one hostname are a conflict, not load balancing.",
        "`ttl` is clamped to 1 minute to 30 days and ignored with `public: true`.",
        "Stable providers (`cloudflare-named`, `cloudflare-managed`, `cloudflare-provisioned`, `cloudflare-token`) autostart by default; pass `autostart: false` to opt out. A relaunched quick tunnel gets a new URL, so `autostart` is only useful for stable-hostname providers. A transient autostart failure (429, 5xx, network) is retried fast with growing bounded jittered delays, then keeps retrying at a slow capped jittered pace while the failure stays transient; `status` stays `error` with `retryAt` set while a retry is pending, while permanent errors (other 4xx, bad config) are not retried.",
        "`public: true` exposes the target to anyone who finds the URL. Use it only for content that is meant to be public.",
        "`targetHost` defaults to `127.0.0.1`; use `localhost` only for an IPv6-bound target. Not available to a session of an app.",
      ],
    },
    tunnel_list: {
      effect: "read",
      examples: [
        {
          label: "Active tunnels only",
          args: { onlyActive: true },
          outcome: "Returns `{ tunnels }` in a compact projection (id, name, label, provider, targetPort, publicUrl, url, access, status, retryAt, retryAttempt, hostname).",
        },
        {
          label: "Full descriptors, one page",
          args: { full: true, limit: 20 },
          outcome: "Adds pid, stoppedAt, lastError, targetHost, autostart, tunnelId and credentialsFile; paged with a cursor.",
        },
      ],
      returns: "`tunnels[].id` and `.name`, accepted as `tunnelId` by the other tools.",
      pitfalls: ["The list includes stopped and errored tunnels unless `onlyActive` is set."],
    },
    tunnel_status: {
      effect: "read",
      examples: [
        {
          label: "Read one tunnel by its name",
          args: { tunnelId: "vite-preview" },
          outcome: "Returns the full descriptor; `cloudflare-managed` adds `health` and, during a hostname swap, `hostnames`.",
        },
      ],
      returns: "`status`, `url`, `health` ({ state: active, degraded or error, reason? }), `hostnames`, and `retryAt`/`retryAttempt` while a boot autostart retry is scheduled after a transient error.",
    },
    tunnel_login: {
      effect: "external",
      examples: [
        {
          label: "Start a device login",
          args: { slug: "cloudflare-provisioned" },
          outcome: "Returns `{ status: \"pending\", userCode, verificationUri, expiresAt }`; the daemon keeps polling in the background.",
        },
        {
          label: "Forget the stored session",
          args: { slug: "cloudflare-provisioned", logout: true },
          outcome: "Returns `{ status: \"logged_out\" }`.",
        },
      ],
      returns: "`status` (pending, logged_in, logged_out or failed). No token is ever returned.",
      pitfalls: [
        "Call it again to read the state: it returns the current state instead of starting a second login.",
        "A provider without a login flow answers `provider '<slug>' has no login`.",
      ],
      humanGate: {
        when: "when `status` is `pending`",
        action:
          "Show the person `verificationUri` and `userCode`; they open the page in their browser and approve there. No tool can approve for them.",
      },
    },
    tunnel_revoke: {
      effect: "write",
      examples: [
        {
          label: "Rotate a leaked link",
          args: { tunnelId: "vite-preview" },
          outcome: "Every earlier link and cookie stops working at once; returns the descriptor with a fresh signed `url` on a fresh TTL window.",
        },
      ],
      returns: "The descriptor with the new `url` and `expiresAt`.",
      pitfalls: [
        "It errors for a `public: true` tunnel (no guard) and for a tunnel that is not active.",
        "The tunnel keeps running: use `tunnel_stop` to take it down.",
      ],
    },
    tunnel_stop: {
      effect: "write",
      examples: [
        {
          label: "Stop a tunnel",
          args: { tunnelId: "vite-preview" },
          outcome: "Returns `{ ok: true, tunnelId }`; the provider process ends and the signed link stops working.",
        },
      ],
      returns: "`ok`. An unknown id is an error pointing at `tunnel_list`.",
      pitfalls: ["It is idempotent on a stopped tunnel, and the descriptor stays listed as stopped. Remote state (managed tunnel, DNS) is kept: see `tunnel_delete`."],
    },
    tunnel_delete: {
      effect: "external",
      examples: [
        {
          label: "Remove a managed tunnel and its DNS",
          args: { tunnelId: "relay" },
          outcome: "Returns `{ ok: true, tunnelId, deleted: true }`; the hostname stops resolving.",
        },
      ],
      returns: "`ok` and `deleted`.",
      pitfalls: [
        "Irreversible. For `cloudflare-managed` it deletes only the records and the tunnel the engine created, and tolerates pieces already gone.",
        "For any other provider it is a stop plus forgetting the descriptor.",
      ],
    },
    tunnel_add_hostname: {
      effect: "external",
      examples: [
        {
          label: "Route a second hostname to the same tunnel",
          args: { tunnelId: "relay", hostname: "relay.example.org" },
          outcome: "Adds the ingress rule and a proxied CNAME, makes it the primary `hostname`/`publicUrl`, and keeps the old hostname live.",
        },
      ],
      returns: "The updated descriptor with every routed hostname in `hostnames`.",
      pitfalls: ["Only for `cloudflare-managed`; the hostname may be on another configured zone of the same account."],
    },
    tunnel_remove_hostname: {
      effect: "external",
      examples: [
        {
          label: "Retire the old hostname",
          args: { tunnelId: "relay", hostname: "relay.example.com" },
          outcome: "Drops its ingress rule and deletes the engine's own CNAME for it.",
        },
      ],
      returns: "The updated descriptor.",
      pitfalls: ["It refuses to remove the last hostname: use `tunnel_delete` for that."],
    },
  },
})
