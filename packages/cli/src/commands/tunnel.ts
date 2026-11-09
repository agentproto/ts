/**
 * `agentproto tunnel create --port <n> [--provider quick] [--name <slug>]
 *                            [--label <text>] [--host <host>] [--ttl <dur>]
 *                            [--public] [--json]`
 * `agentproto tunnel list [--active] [--json]`
 * `agentproto tunnel stop <id-or-name> [--json]`     (alias: delete, rm)
 * `agentproto tunnel purge <id-or-name> [--json]`
 * `agentproto tunnel login <provider> [--logout] [--no-wait] [--json]`
 * `agentproto tunnel add-hostname <id-or-name> <fqdn> [--json]`
 * `agentproto tunnel remove-hostname <id-or-name> <fqdn> [--json]`
 * `agentproto tunnel revoke <id-or-name> [--json]`
 * `agentproto tunnel link create <id-or-name> [--label <name>] [--ttl <1h|24h|7d>] [--json]`
 * `agentproto tunnel link list <id-or-name> [--json]`
 * `agentproto tunnel link revoke <id-or-name> <link-id-or-label> [--json]`
 * `agentproto tunnel status <id-or-name> [--json]`
 *
 * Manage public tunnels via the daemon's /tunnels HTTP routes.
 * Discovers the daemon via the same layered `discoverDaemon()` fallback
 * as `agentproto sessions` (env override > live home runtime.json >
 * central registry > workspace runtime.json; dead-pid descriptors are
 * skipped).
 */
import { parseArgs } from "node:util"
import type { TunnelDescriptor } from "@agentproto/runtime"
import {
  discoverDaemon,
  printNoDaemonError,
  httpPostJson,
  httpGetJson,
  humaniseDelta,
  httpDelete,
} from "./_daemon-helpers.js"

const USAGE = `agentproto tunnel — manage public cloudflared tunnels

Usage:
  agentproto tunnel create --port <n> [--provider <slug>] [--name <slug>]
                           [--label <text>] [--host <host>] [--autostart]
                           [--hostname <fqdn>] [--root <domain>] [--tunnel-id <id>]
                           [--credentials-file <path>] [--ttl <1h|24h|7d>]
                           [--public] [--json]
  agentproto tunnel list   [--active] [--json]
  agentproto tunnel stop   <id-or-name> [--json]       (alias: delete, rm)
  agentproto tunnel purge  <id-or-name> [--json]
  agentproto tunnel login  <provider> [--logout] [--no-wait] [--json]
  agentproto tunnel add-hostname    <id-or-name> <fqdn> [--json]
  agentproto tunnel remove-hostname <id-or-name> <fqdn> [--json]
  agentproto tunnel revoke <id-or-name> [--json]
  agentproto tunnel link create <id-or-name> [--label <name>] [--ttl <1h|24h|7d>] [--json]
  agentproto tunnel link list   <id-or-name> [--json]
  agentproto tunnel link revoke <id-or-name> <link-id-or-label> [--json]
  agentproto tunnel status <id-or-name> [--json]

Private by default: unless --public is passed, an access guard sits in
front of the target — share the printed \`url\` (a signed link, default TTL
24h), not the bare tunnel host. \`tunnel revoke\` invalidates it instantly
without stopping the tunnel; \`tunnel stop\` tears everything down.
\`tunnel link\` issues extra named links with their own expiry and revokes
them one by one; the token is printed once, \`link list\` never shows it.
\`tunnel link\` issues extra named links with their own expiry and revokes
them one by one; the token is printed once, \`link list\` never shows it.

Discovers the daemon the same layered way \`agentproto sessions\` does — see
\`agentproto sessions --help\` or this package's README ("Discovery + token")
for the full fallback order.

Providers (built-in; legacy aliases quick/named accepted):
  cloudflare-quick (default)  Cloudflare Quick Tunnel — no API key, ephemeral
                   *.trycloudflare.com URL (changes every run).
  cloudflare-named A tunnel you provisioned once with the cloudflared CLI,
                   bound to a STABLE hostname that survives restarts. Needs
                   --hostname and --tunnel-id. Add --autostart to relaunch
                   it automatically when the daemon boots.
  cloudflare-managed
                   The daemon creates the Cloudflare tunnel, its ingress and
                   a proxied CNAME through the Cloudflare API, and deletes
                   them on \`tunnel purge\`. Needs --hostname on a zone
                   configured once via the setup_tunnel_provider MCP tool.
                   \`add-hostname\` / \`remove-hostname\` swap hostnames with
                   an overlap window.
  cloudflare-provisioned
                   A provisioning service creates the tunnel (log in once with
                   \`tunnel login cloudflare-provisioned\`). --hostname is
                   optional (the service assigns one); --root picks the domain
                   it assigns under when it serves several (e.g.
                   agentproto.cloud).
  ngrok            Ngrok tunnel — configure its authtoken first via the
                   setup_tunnel_provider MCP tool.
  Any installed third-party provider (@scope/agentproto-adapter-<slug> or
  @scope/agentproto-harness-<slug>) also
  works; the daemon's list_tunnel_adapters tool lists the full set.

One-time named-tunnel setup:
  cloudflared tunnel create <name>
  cloudflared tunnel route dns <name> <hostname>

Examples:
  agentproto tunnel create --port 3000
  agentproto tunnel create --port 5173 --name vite-preview --json
  agentproto tunnel create --port 3040 --name guilde --provider cloudflare-named \\
    --hostname guilde-local.example.com --tunnel-id guilde --autostart
  agentproto tunnel create --port 4000 --provider cloudflare-provisioned \\
    --root agentproto.cloud
  agentproto tunnel list --active
  agentproto tunnel stop vite-preview
  agentproto tunnel status vite-preview
`

export async function runTunnel(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }

  const sub = args[0]
  if (sub === "create") return runCreate(args.slice(1))
  if (sub === "list") return runList(args.slice(1))
  if (sub === "stop" || sub === "delete" || sub === "rm") return runStop(args.slice(1))
  if (sub === "purge") return runPurge(args.slice(1))
  if (sub === "login") return runLogin(args.slice(1))
  if (sub === "add-hostname") return runHostname("add", args.slice(1))
  if (sub === "remove-hostname") return runHostname("remove", args.slice(1))
  if (sub === "revoke") return runRevoke(args.slice(1))
  if (sub === "link") return runLink(args.slice(1))
  if (sub === "status") return runStatus(args.slice(1))

  if (!sub) {
    process.stdout.write(USAGE)
    return 0
  }
  process.stderr.write(
    `agentproto tunnel: unknown subcommand "${sub}"\n` +
      `  Known: create | list | stop | purge | login | add-hostname | remove-hostname | revoke | link | status\n`,
  )
  return 2
}

// ── create ────────────────────────────────────────────────────────────

async function runCreate(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      port: { type: "string" },
      provider: { type: "string" },
      name: { type: "string" },
      label: { type: "string" },
      host: { type: "string" },
      autostart: { type: "boolean" },
      hostname: { type: "string" },
      root: { type: "string" },
      "tunnel-id": { type: "string" },
      "credentials-file": { type: "string" },
      ttl: { type: "string" },
      public: { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  if (!values.port) {
    process.stderr.write(
      "agentproto tunnel create: --port is required.\n" +
        "  Try: agentproto tunnel create --port 3000\n",
    )
    return 2
  }
  const targetPort = Number.parseInt(values.port, 10)
  if (!Number.isFinite(targetPort) || targetPort < 1 || targetPort > 65535) {
    process.stderr.write(
      `agentproto tunnel create: --port must be 1-65535, got "${values.port}"\n`,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto tunnel create")
    return 2
  }
  const endpoint = report.found

  if (
    (values.provider === "named" || values.provider === "cloudflare-named") &&
    (!values.hostname || !values["tunnel-id"])
  ) {
    process.stderr.write(
      "agentproto tunnel create: --provider cloudflare-named requires --hostname and --tunnel-id.\n" +
        "  Provision once: cloudflared tunnel create <name> && cloudflared tunnel route dns <name> <hostname>\n",
    )
    return 2
  }

  if (values.provider === "cloudflare-managed" && !values.hostname) {
    process.stderr.write(
      "agentproto tunnel create: --provider cloudflare-managed requires --hostname.\n",
    )
    return 2
  }

  const body: Record<string, unknown> = { targetPort }
  if (values.provider) body.provider = values.provider
  if (values.name) body.name = values.name
  if (values.label) body.label = values.label
  if (values.host) body.targetHost = values.host
  if (values.autostart) body.autostart = true
  if (values.hostname) body.hostname = values.hostname
  if (values.root) body.root = values.root
  if (values["tunnel-id"]) body.tunnelId = values["tunnel-id"]
  if (values["credentials-file"]) body.credentialsFile = values["credentials-file"]
  if (values.ttl) body.ttl = values.ttl
  if (values.public) body.public = true

  let desc: TunnelDescriptor
  try {
    desc = await httpPostJson<TunnelDescriptor>(
      `${endpoint.url}/tunnels`,
      body,
      endpoint.token,
    )
  } catch (err) {
    process.stderr.write(
      `agentproto tunnel create: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(desc, null, 2) + "\n")
  } else {
    process.stdout.write(
      `tunnel created  id=${desc.id}${desc.name ? `  name=${desc.name}` : ""}\n` +
        `  url    ${desc.url ?? desc.publicUrl}\n` +
        `  target ${desc.targetHost}:${desc.targetPort}\n` +
        `  access ${desc.access ?? "private"}${desc.expiresAt ? `  expires ${desc.expiresAt}` : ""}\n` +
        `  status ${desc.status}\n` +
        (desc.warning ? `  WARNING ${desc.warning}\n` : ""),
    )
  }
  return 0
}

// ── list ──────────────────────────────────────────────────────────────

async function runList(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      active: { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto tunnel list")
    return 2
  }
  const endpoint = report.found

  const qs = values.active ? "?onlyActive=true" : ""
  let result: { tunnels: TunnelDescriptor[] }
  try {
    result = await httpGetJson<{ tunnels: TunnelDescriptor[] }>(
      `${endpoint.url}/tunnels${qs}`,
    )
  } catch (err) {
    process.stderr.write(
      `agentproto tunnel list: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  const tunnels = result.tunnels ?? []
  if (values.json) {
    process.stdout.write(JSON.stringify(tunnels, null, 2) + "\n")
    return 0
  }

  if (tunnels.length === 0) {
    process.stdout.write("No tunnels.\n")
    return 0
  }

  const now = Date.now()
  process.stdout.write(
    `${"ID".padEnd(36)}  ${"NAME".padEnd(16)}  ${"STATUS".padEnd(8)}  ${"PORT".padEnd(5)}  ${"AGE".padEnd(6)}  URL\n`,
  )
  for (const t of tunnels) {
    const age = humaniseDelta(now - new Date(t.createdAt).getTime())
    process.stdout.write(
      `${t.id.padEnd(36)}  ${(t.name ?? "").padEnd(16)}  ${t.status.padEnd(8)}  ${String(t.targetPort).padEnd(5)}  ${age.padEnd(6)}  ${t.url || t.publicUrl || "—"}\n`,
    )
  }
  return 0
}

// ── stop ──────────────────────────────────────────────────────────────

async function runStop(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
    },
  })

  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto tunnel stop: missing id or name.\n" +
        "  Try: agentproto tunnel stop <id-or-name>  (find ids with `agentproto tunnel list`)\n",
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto tunnel stop")
    return 2
  }
  const endpoint = report.found

  try {
    const result = await httpDelete<{ ok: boolean; tunnelId: string }>(
      `${endpoint.url}/tunnels/${encodeURIComponent(id)}`,
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    } else {
      process.stdout.write(`tunnel stopped  ${id}\n`)
    }
    return 0
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(`agentproto tunnel stop: no tunnel "${id}" — try \`agentproto tunnel list\`\n`)
      return 2
    }
    process.stderr.write(`agentproto tunnel stop: ${msg}\n`)
    return 1
  }
}

// ── purge ─────────────────────────────────────────────────────────────

async function runPurge(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
    },
  })

  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto tunnel purge: missing id or name.\n" +
        "  Try: agentproto tunnel purge <id-or-name>\n",
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto tunnel purge")
    return 2
  }
  const endpoint = report.found

  try {
    const result = await httpDelete<{ ok: boolean; tunnelId: string }>(
      `${endpoint.url}/tunnels/${encodeURIComponent(id)}?purge=true`,
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    } else {
      process.stdout.write(`tunnel deleted  ${id}\n`)
    }
    return 0
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(`agentproto tunnel purge: no tunnel "${id}" — try \`agentproto tunnel list\`\n`)
      return 2
    }
    process.stderr.write(`agentproto tunnel purge: ${msg}\n`)
    return 1
  }
}

// ── login ─────────────────────────────────────────────────────────────

type LoginState =
  | { status: "logged_out" }
  | { status: "pending"; userCode: string; verificationUri: string; verificationUriComplete?: string; expiresAt: string }
  | { status: "logged_in"; subject?: string; expiresAt: string }
  | { status: "failed"; reason: string }

const LOGIN_POLL_MS = 3_000
const LOGIN_MAX_WAIT_MS = 15 * 60_000

async function runLogin(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      logout: { type: "boolean" },
      "no-wait": { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  const slug = positionals[0]
  if (!slug) {
    process.stderr.write(
      "agentproto tunnel login: missing provider.\n" +
        "  Try: agentproto tunnel login cloudflare-provisioned\n",
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto tunnel login")
    return 2
  }
  const endpoint = report.found
  const call = () =>
    httpPostJson<LoginState>(
      `${endpoint.url}/tunnels/login`,
      { slug, ...(values.logout ? { logout: true } : {}) },
      endpoint.token,
    )

  let state: LoginState
  try {
    state = await call()
  } catch (err) {
    process.stderr.write(`agentproto tunnel login: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }

  if (state.status === "pending") {
    if (!values.json) {
      process.stdout.write(
        `Open ${state.verificationUriComplete ?? state.verificationUri}\n` +
          `and confirm the code  ${state.userCode}\n` +
          `(expires ${state.expiresAt})\n`,
      )
    }
    if (!values["no-wait"]) {
      if (!values.json) process.stdout.write("Waiting for approval…\n")
      // Stop at the code's own expiry (+ a little slack for the daemon's
      // last poll), and never wait more than LOGIN_MAX_WAIT_MS overall.
      const expiry = Date.parse(state.expiresAt)
      const deadline = Math.min(
        Number.isFinite(expiry) ? expiry + 15_000 : Number.POSITIVE_INFINITY,
        Date.now() + LOGIN_MAX_WAIT_MS,
      )
      while (state.status === "pending") {
        if (Date.now() >= deadline) {
          process.stderr.write(
            "agentproto tunnel login: the code expired before it was approved — run it again\n",
          )
          return 1
        }
        await new Promise(r => setTimeout(r, LOGIN_POLL_MS))
        try {
          state = await call()
        } catch (err) {
          process.stderr.write(`agentproto tunnel login: ${err instanceof Error ? err.message : String(err)}\n`)
          return 1
        }
      }
    }
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(state, null, 2) + "\n")
  } else if (state.status === "logged_in") {
    process.stdout.write(`logged in to ${slug}${state.subject ? ` as ${state.subject}` : ""}\n`)
  } else if (state.status === "logged_out") {
    process.stdout.write(`logged out of ${slug}\n`)
  } else if (state.status === "failed") {
    process.stderr.write(`agentproto tunnel login: ${state.reason}\n`)
  }
  return state.status === "failed" ? 1 : 0
}

// ── add-hostname / remove-hostname ───────────────────────────────────

async function runHostname(
  mode: "add" | "remove",
  args: readonly string[],
): Promise<number> {
  const verb = `agentproto tunnel ${mode}-hostname`
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
    },
  })

  const [id, hostname] = positionals
  if (!id || !hostname) {
    process.stderr.write(
      `${verb}: missing id-or-name and hostname.\n` +
        `  Try: ${verb} <id-or-name> <fqdn>\n`,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, verb)
    return 2
  }
  const endpoint = report.found

  try {
    const base = `${endpoint.url}/tunnels/${encodeURIComponent(id)}/hostnames`
    const desc =
      mode === "add"
        ? await httpPostJson<TunnelDescriptor>(base, { hostname }, endpoint.token)
        : await httpDelete<TunnelDescriptor>(
            `${base}/${encodeURIComponent(hostname)}`,
            endpoint.token,
          )
    if (values.json) {
      process.stdout.write(JSON.stringify(desc, null, 2) + "\n")
    } else {
      process.stdout.write(
        `tunnel ${id}: ${mode === "add" ? "added" : "removed"} ${hostname}\n` +
          `  hostnames ${(desc.hostnames ?? [desc.hostname ?? "—"]).join(", ")}\n`,
      )
    }
    return 0
  } catch (err) {
    process.stderr.write(`${verb}: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

// ── revoke ────────────────────────────────────────────────────────────

async function runRevoke(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
    },
  })

  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto tunnel revoke: missing id or name.\n" +
        "  Try: agentproto tunnel revoke <id-or-name>  (find ids with `agentproto tunnel list`)\n",
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto tunnel revoke")
    return 2
  }
  const endpoint = report.found

  try {
    const desc = await httpPostJson<TunnelDescriptor>(
      `${endpoint.url}/tunnels/${encodeURIComponent(id)}/revoke`,
      {},
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(desc, null, 2) + "\n")
    } else {
      process.stdout.write(
        `tunnel revoked  ${id}\n` +
          `  url      ${desc.url ?? desc.publicUrl}\n` +
          (desc.expiresAt ? `  expires  ${desc.expiresAt}\n` : ""),
      )
    }
    return 0
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`agentproto tunnel revoke: ${msg}\n`)
    return 1
  }
}

// ── link ──────────────────────────────────────────────────────────────

interface GuardLink {
  id: string
  label?: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
  status: "active" | "expired" | "revoked"
}

async function runLink(args: readonly string[]): Promise<number> {
  const action = args[0]
  const verb = `agentproto tunnel link ${action ?? ""}`.trim()
  if (action !== "create" && action !== "list" && action !== "revoke") {
    process.stderr.write(
      "agentproto tunnel link: expected create | list | revoke.\n" +
        "  Try: agentproto tunnel link create <id-or-name> --label alice --ttl 24h\n",
    )
    return 2
  }
  const { values, positionals } = parseArgs({
    args: [...args.slice(1)],
    allowPositionals: true,
    strict: true,
    options: {
      label: { type: "string" },
      ttl: { type: "string" },
      json: { type: "boolean" },
    },
  })
  const [id, link] = positionals
  if (!id || (action === "revoke" && !link)) {
    process.stderr.write(
      `${verb}: missing arguments.\n` +
        `  Try: ${action === "revoke" ? `${verb} <id-or-name> <link-id-or-label>` : `${verb} <id-or-name>`}\n`,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, verb)
    return 2
  }
  const endpoint = report.found
  const base = `${endpoint.url}/tunnels/${encodeURIComponent(id)}/links`

  try {
    if (action === "list") {
      const { links } = await httpGetJson<{ links: GuardLink[] }>(base)
      if (values.json) {
        process.stdout.write(JSON.stringify(links, null, 2) + "\n")
      } else if (links.length === 0) {
        process.stdout.write("No links.\n")
      } else {
        process.stdout.write(
          `${"ID".padEnd(10)}  ${"LABEL".padEnd(20)}  ${"STATUS".padEnd(8)}  EXPIRES\n`,
        )
        for (const l of links) {
          process.stdout.write(
            `${l.id.padEnd(10)}  ${(l.label ?? "(default)").padEnd(20)}  ${l.status.padEnd(8)}  ${l.expiresAt}\n`,
          )
        }
      }
      return 0
    }
    if (action === "create") {
      const body: Record<string, unknown> = {}
      if (values.label) body.label = values.label
      if (values.ttl) body.ttl = values.ttl
      const created = await httpPostJson<GuardLink & { url: string }>(base, body, endpoint.token)
      if (values.json) {
        process.stdout.write(JSON.stringify(created, null, 2) + "\n")
      } else {
        process.stdout.write(
          `link created  id=${created.id}${created.label ? `  label=${created.label}` : ""}\n` +
            `  url      ${created.url}\n` +
            `  expires  ${created.expiresAt}\n` +
            "  The token is shown once; `link list` will not print it again.\n",
        )
      }
      return 0
    }
    const revoked = await httpDelete<GuardLink>(`${base}/${encodeURIComponent(link!)}`, endpoint.token)
    if (values.json) {
      process.stdout.write(JSON.stringify(revoked, null, 2) + "\n")
    } else {
      process.stdout.write(`link revoked  id=${revoked.id}${revoked.label ? `  label=${revoked.label}` : ""}\n`)
    }
    return 0
  } catch (err) {
    process.stderr.write(`${verb}: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

// ── status ────────────────────────────────────────────────────────────

async function runStatus(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
    },
  })

  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto tunnel status: missing id or name.\n" +
        "  Try: agentproto tunnel status <id-or-name>\n",
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto tunnel status")
    return 2
  }
  const endpoint = report.found

  let desc: TunnelDescriptor
  try {
    desc = await httpGetJson<TunnelDescriptor>(
      `${endpoint.url}/tunnels/${encodeURIComponent(id)}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(`agentproto tunnel status: no tunnel "${id}" — try \`agentproto tunnel list\`\n`)
      return 2
    }
    process.stderr.write(`agentproto tunnel status: ${msg}\n`)
    return 1
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(desc, null, 2) + "\n")
  } else {
    const now = Date.now()
    const age = humaniseDelta(now - new Date(desc.createdAt).getTime())
    process.stdout.write(
      `id       ${desc.id}\n` +
        (desc.name ? `name     ${desc.name}\n` : "") +
        (desc.label ? `label    ${desc.label}\n` : "") +
        `provider ${desc.provider}\n` +
        (desc.hostname ? `hostname ${desc.hostname}\n` : "") +
        (desc.hostnames && desc.hostnames.length > 1
          ? `hostnames ${desc.hostnames.join(", ")}\n`
          : "") +
        (desc.tunnelId ? `tunnelId ${desc.tunnelId}\n` : "") +
        (desc.autostart ? `autostart yes\n` : "") +
        `target   ${desc.targetHost}:${desc.targetPort}\n` +
        `url      ${desc.url ?? desc.publicUrl ?? "—"}\n` +
        `access   ${desc.access ?? "private"}\n` +
        (desc.expiresAt ? `expires  ${desc.expiresAt}\n` : "") +
        `status   ${desc.status}\n` +
        (desc.health
          ? `health   ${desc.health.state}${desc.health.reason ? ` (${desc.health.reason})` : ""}\n`
          : "") +
        `pid      ${desc.pid ?? "—"}\n` +
        `created  ${desc.createdAt} (${age} ago)\n` +
        (desc.stoppedAt ? `stopped  ${desc.stoppedAt}\n` : "") +
        (desc.lastError ? `error    ${desc.lastError}\n` : "") +
        (desc.warning ? `WARNING  ${desc.warning}\n` : ""),
    )
  }
  return 0
}


