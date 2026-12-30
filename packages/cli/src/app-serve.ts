/**
 * `agentproto app serve [appDir] [--port <n>] [--json]`
 *
 * Serve an agentproto app's `.agentproto/ui/` as a standalone webapp with a
 * working `window.McpApp` bridge, so the same UI that renders inside an
 * MCP-Apps panel runs in a plain browser tab with full MCP connectivity.
 *
 * Two moving parts:
 *
 *   1. A tiny static server (Node `http` + `fs`) that serves the app's
 *      `ui/` directory (index.html, CSS, JS, images) and injects the
 *      standalone bridge script into every `index.html` response.
 *
 *   2. The bridge. Unlike a host iframe (which talks JSON-RPC over
 *      `postMessage`) or the installed-app REST twin (which POSTs to the
 *      daemon's sibling `./tool-call` route), a raw app dir has no installed
 *      appId behind it — so the daemon's `/apps/:appId/tool-call` route can't
 *      target it. Instead `app serve` holds its OWN protocol client to the
 *      daemon's `/mcp` Streamable-HTTP endpoint (the same
 *      `Client` + `StreamableHTTPClientTransport` pair `mcp-bridge` uses) and
 *      exposes a same-origin JSON `POST /__agentproto/tool-call` route. The
 *      in-page bridge POSTs there; the route forwards the call through the
 *      client and returns the raw MCP `CallToolResult` envelope — the exact
 *      shape an MCP-Apps host's `tools/call` reply carries, so an app's own
 *      unwrapping code behaves identically in panel and standalone modes.
 *
 * Why not have the browser fetch the daemon's `/mcp` directly? That endpoint
 * is an MCP Streamable-HTTP transport (stateful/stateless, per-request
 * transport rebuild, SSE-streamed by default); a bare `tools/call` fetch from
 * the page misses the `Mcp-Protocol-Version` header negotiation and the SSE
 * response framing. Holding the client server-side sidesteps all of it and
 * keeps the injected bridge to a few lines of pure fetch.
 *
 * Port resolution (lowest wins):
 *   `--port <n>` > `PORT` env > APP.md frontmatter `ui.port` > OS auto-assign (listen 0).
 * A declared `ui.port` that's already taken falls back to auto-assign rather
 * than failing; an explicit `--port` that's taken is a hard error.
 */

import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { fingerprintOf, MAX_REQUEST_ID_LENGTH, parseRequestId, toolCallDedupe } from "@agentproto/runtime/tool-call-dedupe"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { extname, join, normalize, resolve, sep, dirname } from "node:path"
import { parseArgs } from "node:util"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { readFrontMatter } from "@agentproto/manifest/front-matter"

import { isSameApp } from "@agentproto/apps"
import { appDataPlanDir } from "@agentproto/runtime/app-data-plan"
import {
  IMMUTABLE_CACHE_CONTROL,
  appUiContentType,
  createEncodedRepresentation,
  createRepresentationCache,
  isCompressibleContentType,
  isValidAppUiAssetName,
  sendRepresentation,
  type EncodedRepresentation,
  type RepresentationCache,
} from "@agentproto/runtime/app-ui-delivery"
import {
  loadAppBundledTools,
  parseExposedTools,
  peekAppUi,
  resolveExposedTools,
  validateExposedToolsAgainstBundle,
  type ResolvedExposedTool,
} from "@agentproto/app"
import { DAEMON_TOOL_NAMES } from "@agentproto/runtime/daemon-tool-names"
import { ensureAppUiBuilt } from "@agentproto/runtime/app-ui-build"
import { APP_UI_DISCOVERY_TOOLS, RUNNER_SELECT_SCRIPT } from "@agentproto/app-client/runner-select"
import { pathExists } from "./commands/skill-install/shared.js"
import { expandHome } from "./commands/skill-install/pack-resolve.js"
import { STAGEBOARD_JS_PATH, serveStageboard } from "./stageboard/serve.js"
import { e2bHint, type E2bHintInput } from "./app-serve-e2b.js"
import { DEFAULT_BRIDGE_POLICY, gateBridge, parseAllowOrigins, publicUrlOrigin, type BridgeOriginPolicy } from "./app-serve-origin.js"
import { enforceAccess, isLoopbackHost as isLoopbackHostName, resolveAccessToken, type ResolvedAccessToken } from "./app-serve-auth.js"
import { guardClientCalls, resolveDaemonTarget } from "./daemon-target.js"

// ── installed-app registry (shared with daemon's ~/.agentproto/apps.json) ──

import { existsSync, readFileSync } from "node:fs"

interface AppsJsonFile {
  apps?: {
    appId: string
    dir: string
    dataDir?: string
    version?: string
    license?: { editions?: unknown }
    source?: { kind?: string; url?: string; catalogId?: { url?: string } }
  }[]
  runs?: unknown[]
  applied?: unknown[]
}

function loadAppsJson(): AppsJsonFile {
  // Resolve at call time (not module load) so a relocated AGENTPROTO_HOME /
  // HOME is honoured without a fresh import.
  const path = join(agentprotoHome(), "apps.json")
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, "utf8")) as AppsJsonFile
  } catch {
    return {}
  }
}

/**
 * Every installed app's directory, for a caller about to remove files: unlike
 * {@link listInstalledApps}, doubt is not "no app". No `apps.json` means none;
 * one that is there but cannot be read, parsed or understood throws.
 */
export function installedAppDirsStrict(): string[] {
  const path = join(agentprotoHome(), "apps.json")
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { apps?: unknown } | null
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("not a JSON object")
    if (data.apps === undefined) return []
    if (!Array.isArray(data.apps)) throw new Error("`apps` is not a list")
    return data.apps.map((app: unknown) => {
      const dir = (app as { dir?: unknown } | null)?.dir
      if (typeof dir !== "string" || dir === "") throw new Error("an app has no `dir`")
      return dir
    })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new Error(
      `cannot read the installed apps from ${path}, so no worktree is removed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Resolve an installed app's directory by its `appId`. Returns `undefined`
 *  when no app with that id is registered. */
export function findInstalledAppDir(appId: string): string | undefined {
  const data = loadAppsJson()
  const app = data.apps?.find((a) => a.appId === appId)
  return app?.dir
}

/** The license noted on an installed paid app, `undefined` when there is none. */
export function installedAppLicense(appId: string): { editions?: string[] } | undefined {
  const { apps } = loadAppsJson()
  const license = (Array.isArray(apps) ? apps : []).find((a) => isSameApp(a.appId, appId))?.license
  if (license === undefined) return undefined
  const { editions } = license
  return Array.isArray(editions) ? { editions: editions.filter((e): e is string => typeof e === "string") } : {}
}

/** One installed-app record as the CLI list verb reads it: `appId`, `dir`,
 *  `dataDir` (defaulting, for entries written before the field existed, to
 *  the data plan's `<data root>/<encoded appId>`, the same resolution the
 *  daemon's data plane uses; `runAppList` seeds the plan from the config
 *  first), plus the recorded `version` and normalized install `source`
 *  when present. */
export interface InstalledAppListing {
  appId: string
  dir: string
  dataDir: string
  version?: string
  source?: { kind: string; url?: string; catalogUrl?: string }
}

/** Every registered app in `~/.agentproto/apps.json`. */
export function listInstalledApps(): InstalledAppListing[] {
  const data = loadAppsJson()
  return (Array.isArray(data.apps) ? data.apps : []).map((a) => {
    const raw = a.source
    const source: InstalledAppListing["source"] | undefined = raw
      ? {
          kind: typeof raw.kind === "string" ? raw.kind : "local",
          ...(typeof raw.url === "string" ? { url: raw.url } : {}),
          ...(typeof raw.catalogId?.url === "string" ? { catalogUrl: raw.catalogId.url } : {}),
        }
      : undefined
    return {
      appId: a.appId,
      dir: a.dir,
      dataDir: a.dataDir ?? appDataPlanDir(a.appId),
      ...(typeof a.version === "string" ? { version: a.version } : {}),
      ...(source ? { source } : {}),
    }
  })
}

const USAGE = `agentproto app serve — serve an app's UI as a standalone webapp

Usage:
  agentproto app serve [appDir] [--port <n>] [--host <addr>] [--allow-origin <origin>] [--app <appId>]
                       [--access-token-file <path>] [--insecure-no-auth]
                       [--remote-mcp-url <url>] [--remote-mcp-auth <token>]
                       [--remote-app-id <appId>] [--json]

appDir:
  Directory holding a valid .agentproto/APP.md + .agentproto/ui/. Defaults to
  the current directory. Ignored when --app is given. Ignored in remote mode.

--app <appId>:
  Serve an INSTALLED app by its id (resolved from ~/.agentproto/apps.json).
  When given, appDir is ignored — the registered directory is used instead.
  Install an app first: agentproto app install <dir>

Remote mode (--remote-mcp-url set):
  Instead of serving a local app dir and proxying tool calls to the local
  daemon, connect the MCP bridge to a REMOTE MCP server and render one of
  ITS MCP-Apps \`ui://\` resources as a browser tab. There is no local app
  directory in this mode — the HTML is fetched over MCP (readResource) and
  no APP.md ui.tools allowlist applies (all tools the remote server exposes
  are forwarded; the loopback bind is the safety gate).

  --remote-mcp-url <url>:
    Streamable-HTTP MCP endpoint of the remote server (e.g.
    https://api.example.com/mcp). Enables remote mode. Env:
    AGENTPROTO_REMOTE_MCP_URL.
  --remote-mcp-auth <token>:
    Bearer token sent as the Authorization header on every MCP request to
    the remote server (e.g. a \`gld_…\` API key for Acme). Env:
    AGENTPROTO_REMOTE_MCP_AUTH.
  --remote-app-id <appId>:
    The MCP-Apps app id to render, or a full \`ui://…\` resource URI.
    A bare id is fetched as \`ui://<appId>\`. Env: AGENTPROTO_REMOTE_APP_ID.

--port <n>:
  Port to bind. Falls back to the PORT env var (so launchers that assign a
  port via PORT — e.g. Claude Code's autoPort — work without a hardcoded
  flag), then the app's declared "ui.port" (APP.md frontmatter),
  else an OS-assigned free port. A taken declared port falls back to
  auto-assign; a taken explicit --port is an error. (No APP.md is read in
  remote mode — there, --port or auto-assign applies.)

--host <addr>:
  Address to bind (default: 127.0.0.1 — loopback only). Pass 0.0.0.0 to
  expose on all interfaces. This is an explicit opt-in: a warning is printed
  to stderr when a non-default address is used. Beyond loopback, the static
  page stays open but tool calls and uploads (/__agentproto/*) need an access
  token, as "Authorization: Bearer <token>" or the cookie a first visit with
  ?t=<token> sets. The token comes from --access-token-file, else the
  AGENTPROTO_APP_SERVE_TOKEN env var, else it is generated into the daemon
  state dir (~/.agentproto/app-serve/, mode 0600), outside the app folder.
  Inside an E2B sandbox, the public https://<port>-<sandboxId>.e2b.app/
  address is printed, with the --host it takes.

--allow-origin <origin>:
  Let a page served from this web origin (https://host[:port]) call the tool
  and upload routes (/__agentproto/*), and accept it as the Host name when
  listening on loopback (a tunnel or reverse proxy in front). May be repeated.
  Never "*". Without it only this server's own pages are answered: the served
  address, a loopback page (a dev server on another local port), the origin of
  AGENTPROTO_PUBLIC_URL; any other Origin, "null" included, gets 403 before the
  request body is read, and a loopback bind refuses a Host that is not loopback.
  A page opened from file:// sends "null": serve it with app serve instead.

--access-token-file <path>:
  Read the access token from this file (created with a fresh token when
  missing). Never pass the token itself on the command line.

--insecure-no-auth:
  Skip the access token on a non-loopback bind (for a setup that already
  authenticates in front of this server). Tool calls are then open to anyone
  who can reach the address.

The served UI gets a window.McpApp bridge whose callTool forwards to the
daemon's /mcp endpoint (http://127.0.0.1:<daemon.port>/mcp) — or, in remote
mode, to the configured remote MCP server. Start the daemon first:
agentproto serve`

// reserved route the in-page bridge POSTs tool calls to — a double-underscore
// prefix no app's ui/ static files should collide with. Exported so `app dev`
// (a separate bridge-only server, see app-dev.ts) POSTs to the same path.
export const TOOL_CALL_PATH = "/__agentproto/tool-call"

// sibling reserved route a browser UI POSTs raw file bytes to, landing in
// `<appDir>/inbox/`.
const UPLOAD_PATH = "/__agentproto/upload"

/** Hard cap on an upload's body size — 200 MB. */
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024

/**
 * Resolve the hostname/IP to bind the static server to.
 * Defaults to `127.0.0.1` (loopback only). Pass `--host <addr>` to opt in to
 * a broader bind; the caller is responsible for printing the warning.
 */
export function resolveListenHost(hostOpt?: string): string {
  return hostOpt ?? "127.0.0.1"
}

/**
 * Resolve the daemon's /mcp URL from config — mirrors mcp-bridge. Exported
 * for `app dev`, which holds its own daemon MCP client the same way `app
 * serve` does.
 */
export async function resolveDaemonMcpUrl(): Promise<string> {
  return (await resolveDaemonTarget()).mcpUrl
}

/**
 * Build a lazy, cached getter for a Streamable-HTTP MCP client to the
 * daemon's /mcp endpoint. The client connects on first use and is reused
 * across calls; a failed connect attempt drops the cached promise so the
 * next call retries rather than permanently surfacing the first failure.
 * Shared by `app serve` and `app dev` — both hold their own protocol client
 * to the daemon rather than proxying through an installed appId.
 *
 * `authToken` (optional) is sent as the Authorization header on every
 * request — the remote-target path (`--remote-mcp-url`); the local daemon
 * needs no auth header.
 */
export function createDaemonMcpClientGetter(
  daemonMcpUrl: string,
  clientName: string,
  opts?: { authToken?: string; guardForeignHome?: boolean },
): () => Promise<Client> {
  let clientPromise: Promise<Client> | null = null
  return (): Promise<Client> => {
    if (!clientPromise) {
      clientPromise = (async () => {
        const client = new Client(
          { name: clientName, version: "0.1.0" },
          { capabilities: {} },
        )
        // No operator proof here on purpose: this process serves an app's pages and tools to whoever opens
        // them (agents, a browser page), so it must not speak to the daemon as the operator.
        const transport = new StreamableHTTPClientTransport(new URL(daemonMcpUrl), {
          ...(opts?.authToken ? { requestInit: { headers: { Authorization: `Bearer ${opts.authToken}` } } } : {}),
        })
        await client.connect(transport)
        // Only a path that forwards someone else's tool calls to the local daemon asks for the guard
        // (`app serve`, `app dev`); a CLI verb making its own calls, and a remote target, do not.
        if (opts?.guardForeignHome === true) guardClientCalls(client, daemonMcpUrl, clientName.replace(/^agentproto-/, "").replace("-", " "))
        return client
      })().catch((err) => {
        clientPromise = null
        throw err
      })
    }
    return clientPromise
  }
}

/** Remote-target configuration for `app serve` — parsed from CLI flags with
 *  env-var fallbacks. When `url` is set, `app serve` connects its MCP client
 *  to the remote server instead of the local daemon and renders one of ITS
 *  `ui://` resources. */
export interface RemoteMcpTarget {
  /** Remote Streamable-HTTP MCP endpoint (e.g. https://api.example.com/mcp). */
  url: string
  /** Bearer token sent as the Authorization header (e.g. a Acme `gld_` API key). */
  authToken?: string
  /** MCP-Apps app id to render (bare id → `ui://<id>`; a full `ui://` URI passes through). */
  appId?: string
}

/** `parseArgs` with `strict:false` widens option values to
 *  `string | boolean | undefined` — same loose shape `runAppServe` narrows
 *  with `typeof` checks below. */
type LooseArgsValues = Record<string, string | boolean | undefined>

function looseString(v: string | boolean | undefined): string | undefined {
  return typeof v === "string" ? v : undefined
}

/** Resolve the remote-target configuration from CLI values + env fallbacks.
 *  Returns undefined when neither a flag nor its env var is set (the default
 *  local-daemon path, byte-for-byte today's behavior). */
export function resolveRemoteMcpTarget(
  values: LooseArgsValues,
): RemoteMcpTarget | undefined {
  const url = (
    looseString(values["remote-mcp-url"]) ?? process.env.AGENTPROTO_REMOTE_MCP_URL
  )?.trim()
  if (!url) return undefined
  const appId = (
    looseString(values["remote-app-id"]) ?? process.env.AGENTPROTO_REMOTE_APP_ID
  )?.trim()
  const authToken = (
    looseString(values["remote-mcp-auth"]) ?? process.env.AGENTPROTO_REMOTE_MCP_AUTH
  )?.trim()
  return {
    url,
    ...(authToken ? { authToken } : {}),
    ...(appId ? { appId } : {}),
  }
}

/** Normalize a bare MCP-Apps app id to its `ui://` resource URI; a value that
 *  already carries a scheme (e.g. `ui://dashboard`) passes through unchanged. */
export function resolveRemoteAppResourceUri(appId: string): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(appId)) return appId
  return `ui://${appId}`
}

/**
 * Fetch the HTML of a remote MCP-Apps resource (`ui://…`) through the MCP
 * client's resource-read mechanism — the remote twin of reading
 * `<appDir>/.agentproto/ui/index.html` off disk. Returns the resource's
 * text content (stripped of its leading `data:` URI prefix when the server
 * encodes it that way), or null when the resource is missing / unreadable.
 */
export async function readRemoteAppHtml(
  client: Client,
  resourceUri: string,
): Promise<string | null> {
  let result
  try {
    result = await client.readResource({ uri: resourceUri })
  } catch {
    return null
  }
  for (const content of result.contents) {
    const raw = "text" in content ? content.text : undefined
    if (typeof raw !== "string" || raw.length === 0) continue
    // MCP-Apps hosts commonly emit the HTML as a data: URI (`text/html;base64,…`)
    // — unwrap it so the static server can serve the bare HTML like a local ui/ dir.
    const text = raw.startsWith("data:") ? fromDataUri(raw) : raw
    if (text) return text
  }
  return null
}

/** Decode the payload of a `data:[<mediatype>][;base64],<data>` URI into text. */
function fromDataUri(dataUri: string): string | null {
  const comma = dataUri.indexOf(",")
  if (comma === -1) return null
  const meta = dataUri.slice("data:".length, comma)
  const payload = dataUri.slice(comma + 1)
  try {
    if (meta.includes(";base64")) return Buffer.from(payload, "base64").toString("utf8")
    return decodeURIComponent(payload)
  } catch {
    return null
  }
}

/**
 * Handle a `POST /__agentproto/tool-call` request end-to-end: read the JSON
 * body (capped at 1MB), forward it through `callDaemonTool`, and write the
 * response. Shared by `app serve` (same-origin static server) and `app dev`
 * (bridge-only CORS server) so the wire contract is identical between them.
 *
 * `allowedTools` is the app's `ui.tools` allowlist from APP.md. When defined,
 * only the listed tools are forwarded; when `undefined` (field absent from
 * APP.md), all tools are allowed. Pass `[]` to block everything.
 */
export function handleToolCallRequest(
  req: IncomingMessage,
  res: ServerResponse,
  getClient: () => Promise<Client>,
  allowedTools?: readonly string[],
): void {
  let raw = ""
  req.setEncoding("utf8")
  req.on("data", (chunk: string) => {
    raw += chunk
    if (raw.length > 1_000_000) {
      req.destroy()
    }
  })
  req.on("end", () => {
    void (async () => {
      let body: unknown
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "bad_request", message: "body is not valid JSON." }))
        return
      }
      // A page-minted id for this one call: a browser resend after a dropped connection runs the tool once.
      const requestId = parseRequestId((body as { requestId?: unknown } | null)?.requestId)
      if (requestId === null) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "bad_request", message: `"requestId" must be a string of 1 to ${MAX_REQUEST_ID_LENGTH} characters from A-Z a-z 0-9 _ . : -.` }))
        return
      }
      if (requestId !== undefined && body && typeof body === "object") {
        const { name, args } = body as { name?: unknown; args?: unknown }
        const gone = new AbortController()
        res.once("close", () => { if (!res.writableEnded) gone.abort() })
        const outcome = await toolCallDedupe().run(
          JSON.stringify([req.headers.authorization ?? null, req.headers.cookie ?? null, req.url ?? null]),
          requestId,
          fingerprintOf(name, args),
          gone.signal,
          async () => {
            const [status, result] = await callDaemonTool(getClient, body, allowedTools)
            return { status, body: JSON.stringify(result) }
          },
        )
        if (gone.signal.aborted) return
        if (outcome.kind === "conflict") {
          res.writeHead(409, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "request_id_reused", message: "this requestId was already used for a different call; nothing was run." }))
          return
        }
        res.writeHead(outcome.reply.status, { "content-type": "application/json" })
        res.end(outcome.reply.body)
        return
      }
      const [status, result] = await callDaemonTool(getClient, body, allowedTools)
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(result))
    })()
  })
}

/**
 * `POST /__agentproto/tool-call` body `{ name, args? }`, returning the raw MCP
 * `CallToolResult` envelope. Returns a 2-tuple `[status, body]` so the caller
 * chooses the error framing; carries `isError` results as 200 (the same way a
 * postMessage host's `tools/call` reply RESOLVES with them).
 *
 * `allowedTools`: when defined, only listed tool names — UNION
 * `APP_UI_DISCOVERY_TOOLS` (`adapter_list`, `harness_list`,
 * `harness_preset_list`, always
 * allowed so `@agentproto/app-client/runner-select`'s `mountRunnerSelect`
 * works out of the box) — are forwarded (403 otherwise). When `undefined`
 * (APP.md omits `ui.tools`), all tools pass. Mirrors the `ui.tools`
 * allowlist that `/apps/:appId/tool-call` enforces via `performAppToolCall`
 * in the daemon.
 */
export async function callDaemonTool(
  getClient: () => Promise<Client>,
  body: unknown,
  allowedTools?: readonly string[],
): Promise<[number, unknown]> {
  if (
    !body ||
    typeof body !== "object" ||
    typeof (body as { name?: unknown }).name !== "string" ||
    (body as { name: string }).name.length === 0
  ) {
    return [400, { error: "bad_request", message: 'body must be `{ "name": string, args?: object }`.' }]
  }
  const { name, args } = body as { name: string; args?: unknown }
  // The UI's callTool wrapper always sends `name: "app_tool_call"` with the
  // real tool nested at `args.tool` (see http-server.ts's `/apps/:appId/
  // tool-call` route). Check that inner name against the allowlist instead
  // of the wrapper name, or every UI call 403s regardless of ui.tools.
  const effectiveName =
    name === "app_tool_call" && args && typeof args === "object" && typeof (args as { tool?: unknown }).tool === "string"
      ? (args as { tool: string }).tool
      : name
  const isDiscoveryTool = (APP_UI_DISCOVERY_TOOLS as readonly string[]).includes(effectiveName)
  if (allowedTools !== undefined && !allowedTools.includes(effectiveName) && !isDiscoveryTool) {
    return [
      403,
      {
        error: "forbidden",
        message: `tool "${effectiveName}" is not in this app's ui.tools allowlist: ${allowedTools.length > 0 ? allowedTools.join(", ") : "(empty)"}`,
      },
    ]
  }
  let client: Client
  try {
    client = await getClient()
  } catch (err) {
    return [
      502,
      {
        error: "daemon_unreachable",
        message:
          `could not reach the MCP endpoint: ` +
          `${err instanceof Error ? err.message : String(err)}. ` +
          `Is the target server running? (For the local daemon, start it first: ` +
          `agentproto serve.)`,
      },
    ]
  }
  try {
    const callArgs: Record<string, unknown> =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {}
    const result = await client.callTool({
      name,
      arguments: callArgs,
    })
    return [200, result]
  } catch (err) {
    return [502, { error: "tool_call_failed", message: err instanceof Error ? err.message : String(err) }]
  }
}

/**
 * The port the caller asked for, before validation: an explicit `--port`
 * wins; otherwise a non-empty `PORT` env var counts as an implicit `--port`
 * (launchers such as Claude Code's `autoPort` hand the assigned port over
 * this way). Both are treated as explicit — a taken port is an error, not a
 * fall-back. Returns undefined when neither is set.
 */
export function resolveRequestedPort(
  portOpt: string | undefined,
  env: Record<string, string | undefined> = process.env,
): { value: string; source: "--port" | "PORT env" } | undefined {
  if (typeof portOpt === "string" && portOpt.length > 0) {
    return { value: portOpt, source: "--port" }
  }
  const fromEnv = env.PORT
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return { value: fromEnv.trim(), source: "PORT env" }
  }
  return undefined
}

/**
 * The `app serve` request handler, extracted so the standalone server and
 * tests share one route table. `uiRoot` is the RESOLVED UI root (APP.md
 * `ui.path`'s directory, or the legacy `.agentproto/ui/` fallback) — the
 * caller owns the resolution; this handler only serves from it.
 */
export function createAppServeRequestHandler(opts: {
  uiRoot: string
  appDir: string
  bridgeScript: string
  allowedTools: string[] | undefined
  getClient: () => Promise<Client>
  /** When set, `/__agentproto/*` needs this token (see app-serve-auth.ts). */
  accessToken?: string
  /** Who may call the bridge (see app-serve-origin.ts). Default: loopback listen, no extra origin. */
  bridgePolicy?: BridgeOriginPolicy
}): (req: IncomingMessage, res: ServerResponse) => void {
  // Encoded html/asset bodies, stamped by mtime + size (app-ui-delivery.ts).
  const representations = createRepresentationCache(64)
  return (req, res) => {
    // Only this server's own pages (its address, a loopback dev server, an `--allow-origin`) may call
    // `/__agentproto/*`: a browser sends any web page's request to a local address, and tools like
    // command_execute need no cookie to be dangerous. Refused with 403 before any body is read.
    if (gateBridge(req, res, opts.bridgePolicy ?? DEFAULT_BRIDGE_POLICY)) return

    if (opts.accessToken !== undefined && enforceAccess(req, res, opts.accessToken)) return

    const urlPath = (req.url ?? "/").split("?")[0] ?? "/"
    if (req.method === "POST" && urlPath === TOOL_CALL_PATH) {
      handleToolCallRequest(req, res, opts.getClient, opts.allowedTools)
      return
    }
    if (urlPath === UPLOAD_PATH) {
      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "method_not_allowed" }))
        return
      }
      void handleUpload(req, res, opts.appDir)
      return
    }
    if (req.method === "GET" && urlPath === STAGEBOARD_JS_PATH) {
      void serveStageboard(res, urlPath)
      return
    }
    // The daemon's URL shapes (`/apps/:appId/ui`, `/apps/:appId/ui/assets/
    // :file`), so a build that loads its chunks from the daemon's assets
    // route runs unchanged here. Single-app server: any appId segment maps
    // to the one ui root being served.
    if (req.method === "GET") {
      const asset = urlPath.match(APP_UI_ASSET_PATH_RE)
      if (asset) {
        void serveAppUiAsset(opts.uiRoot, asset[2]!, req, res, representations)
        return
      }
      if (APP_UI_PAGE_PATH_RE.test(urlPath)) {
        void serveStatic(opts.uiRoot, "/", opts.bridgeScript, req, res, representations)
        return
      }
    }
    void serveStatic(opts.uiRoot, req.url ?? "/", opts.bridgeScript, req, res, representations)
  }
}

/**
 * Extract the app's declared `ui.port` from `<dir>/.agentproto/APP.md`
 * frontmatter, if any. Returns undefined when absent/unparseable — never
 * throws on a bad value, so a hand-edited APP.md doesn't brick `serve`.
 */
export async function readDeclaredUIPort(appDir: string): Promise<number | undefined> {
  const appMdPath = join(appDir, ".agentproto", "APP.md")
  if (!(await pathExists(appMdPath))) return undefined
  try {
    const raw = await readFile(appMdPath, "utf8")
    const data = readFrontMatter(raw).data as Record<string, unknown>
    const ui = data.ui
    if (!ui || typeof ui !== "object") return undefined
    const port = (ui as Record<string, unknown>).port
    return typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536
      ? port
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Extract the app's declared `ui.tools` string list from
 * `<dir>/.agentproto/APP.md` frontmatter, if any.
 *
 * Returns `string[]` when the field is present (possibly empty), or
 * `undefined` when it is absent — the distinction matters for allowlist
 * enforcement: an explicitly-empty list blocks everything, while an absent
 * list means the app predates the field and we allow all tools (the loopback
 * bind already limits network exposure).
 */
export async function readDeclaredUITools(appDir: string): Promise<string[] | undefined> {
  const appMdPath = join(appDir, ".agentproto", "APP.md")
  if (!(await pathExists(appMdPath))) return undefined
  try {
    const raw = await readFile(appMdPath, "utf8")
    const data = readFrontMatter(raw).data as Record<string, unknown>
    const ui = data.ui
    if (!ui || typeof ui !== "object") return undefined
    const tools = (ui as Record<string, unknown>).tools
    if (!Array.isArray(tools)) return undefined
    return tools.filter((t): t is string => typeof t === "string")
  } catch {
    return undefined
  }
}

/**
 * The app's `exposes.tools`, validated by the same rules `defineApp` applies
 * (plus the daemon-name checks only the CLI/daemon can make) and resolved to
 * MCP name + real input schema. `undefined` only when the app declares no
 * `exposes.tools` key at all (the caller falls back to `ui.tools`); a
 * malformed value (not an array) throws instead of silently falling back, as
 * does the first violated rule, so a bad APP.md never half-registers. An
 * explicit `[]` resolves to `[]` (nothing exposed).
 */
export async function readDeclaredExposedTools(appDir: string): Promise<ResolvedExposedTool[] | undefined> {
  const appMdPath = join(appDir, ".agentproto", "APP.md")
  if (!(await pathExists(appMdPath))) return undefined
  let data: Record<string, unknown>
  try {
    data = readFrontMatter(await readFile(appMdPath, "utf8")).data as Record<string, unknown>
  } catch {
    return undefined
  }
  const exposes = data.exposes
  if (!exposes || typeof exposes !== "object") return undefined
  const rawTools = (exposes as Record<string, unknown>).tools
  if (rawTools === undefined) return undefined

  const fail = (msg: string) => new Error(`${appMdPath}: ${msg}`)
  const parsed = parseExposedTools(rawTools, (exposes as Record<string, unknown>).prefix, fail, {
    daemonToolNames: DAEMON_TOOL_NAMES,
  })
  const { tools: bundled } = await loadAppBundledTools(appDir)
  validateExposedToolsAgainstBundle(parsed, { tools: bundled }, fail)
  return resolveExposedTools(parsed, bundled)
}

/**
 * Extract the app's declared `category` from `<dir>/.agentproto/APP.md`
 * frontmatter — the coarse catalog/tree grouping `@agentproto/app`'s
 * `defineApp({ category })` writes (`packages/app/src/emit.ts`). Returns
 * undefined when absent/unparseable — never throws on a hand-edited APP.md.
 */
export async function readDeclaredCategory(appDir: string): Promise<string | undefined> {
  const appMdPath = join(appDir, ".agentproto", "APP.md")
  if (!(await pathExists(appMdPath))) return undefined
  try {
    const raw = await readFile(appMdPath, "utf8")
    const data = readFrontMatter(raw).data as Record<string, unknown>
    return typeof data.category === "string" && data.category.length > 0 ? data.category : undefined
  } catch {
    return undefined
  }
}

/**
 * Extract the book ids declared in `<dir>/.agentproto/APP.md`
 * frontmatter's `library.books` — a convention some apps (e.g. the
 * `create-agentproto-app --template book` scaffold) hand-write directly
 * into their APP.md frontmatter; `@agentproto/app` has no typed
 * support for it. Returns an empty array when the app declares no library
 * block, an empty one, or the file is missing/unparseable — never throws.
 */
export async function readDeclaredLibraryBookIds(appDir: string): Promise<string[]> {
  const appMdPath = join(appDir, ".agentproto", "APP.md")
  if (!(await pathExists(appMdPath))) return []
  try {
    const raw = await readFile(appMdPath, "utf8")
    const data = readFrontMatter(raw).data as Record<string, unknown>
    const library = data.library
    if (!library || typeof library !== "object") return []
    const books = (library as Record<string, unknown>).books
    if (!Array.isArray(books)) return []
    return books
      .filter(
        (b): b is { id: string } =>
          typeof b === "object" && b !== null && typeof (b as { id?: unknown }).id === "string",
      )
      .map((b) => b.id)
  } catch {
    return []
  }
}

/**
 * Sanitize a client-supplied upload filename down to a safe basename, or
 * `null` if it can't be made safe. Strips any directory components (either
 * separator, regardless of host OS) and rejects the result if it's empty, a
 * dotfile, or still contains `..`.
 */
export function sanitizeUploadName(raw: string | null | undefined): string | null {
  if (!raw) return null
  const base = raw.split(/[\\/]/).pop() ?? ""
  if (base.length === 0) return null
  if (base.startsWith(".")) return null
  if (base.includes("..")) return null
  return base
}

/**
 * Pick the on-disk name for an upload inside `inboxDir`: `filename` if free,
 * else `<stem>-2<ext>`, `<stem>-3<ext>`, … before the extension so the
 * original never gets overwritten.
 */
export async function resolveInboxTarget(
  inboxDir: string,
  filename: string,
): Promise<{ path: string; finalName: string }> {
  const ext = extname(filename)
  const stem = filename.slice(0, filename.length - ext.length)
  let candidate = filename
  for (let n = 2; await pathExists(join(inboxDir, candidate)); n++) {
    candidate = `${stem}-${n}${ext}`
  }
  return { path: join(inboxDir, candidate), finalName: candidate }
}

/** Pure accumulator enforcing the upload size cap while streaming chunks in. */
export class UploadSizeTracker {
  private total = 0

  constructor(private readonly limit: number = MAX_UPLOAD_BYTES) {}

  get bytes(): number {
    return this.total
  }

  /** Record a chunk's length; returns true once the running total exceeds the limit. */
  add(length: number): boolean {
    this.total += length
    return this.total > this.limit
  }
}

/**
 * `POST /__agentproto/upload?filename=<name>` — raw body = file bytes.
 * Streams into memory (capped at `MAX_UPLOAD_BYTES`) and writes to
 * `<appDir>/inbox/<finalName>`.
 */
async function handleUpload(
  req: IncomingMessage,
  res: ServerResponse,
  appDir: string,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  const filename = sanitizeUploadName(url.searchParams.get("filename"))
  if (!filename) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "bad_filename" }))
    return
  }

  const chunks: Buffer[] = []
  const tracker = new UploadSizeTracker()
  let responded = false

  req.on("data", (chunk: Buffer) => {
    if (responded) return
    if (tracker.add(chunk.length)) {
      responded = true
      res.writeHead(413, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "payload_too_large" }))
      req.destroy()
      return
    }
    chunks.push(chunk)
  })

  req.on("end", () => {
    if (responded) return
    void (async () => {
      const inboxDir = join(appDir, "inbox")
      await mkdir(inboxDir, { recursive: true })
      const { path: targetPath, finalName } = await resolveInboxTarget(inboxDir, filename)
      const data = Buffer.concat(chunks)
      await writeFile(targetPath, data)
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ path: `inbox/${finalName}`, bytes: data.length }))
    })()
  })

  // Swallow the error a destroyed (over-cap) request emits — already responded.
  req.on("error", () => {
    responded = true
  })
}

/** Same route shapes as the daemon's app-UI page and assets routes. */
const APP_UI_PAGE_PATH_RE = /^\/apps\/.+\/ui\/?$/
const APP_UI_ASSET_PATH_RE = /^\/apps\/(.+?)\/ui\/assets\/([^/]*)$/

/** `GET /apps/:appId/ui/assets/:file` — a flat file from `<uiRoot>/assets/`,
 *  with the daemon's exact rules: `:file` must pass `isValidAppUiAssetName`
 *  and its real path must stay inside the assets dir, else 404; immutable
 *  caching and `accept-encoding` negotiation. */
async function serveAppUiAsset(
  uiRoot: string,
  file: string,
  req: IncomingMessage,
  res: ServerResponse,
  representations: RepresentationCache,
): Promise<void> {
  const notFound = (): void => {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
  }
  if (!isValidAppUiAssetName(file)) return notFound()
  const assetsDir = join(uiRoot, "assets")
  let target: string
  let st
  try {
    const [realDir, realTarget] = await Promise.all([realpath(assetsDir), realpath(join(assetsDir, file))])
    if (!realTarget.startsWith(realDir + sep)) return notFound()
    target = realTarget
    st = await stat(target)
  } catch {
    return notFound()
  }
  if (!st.isFile()) return notFound()
  const contentType = appUiContentType(extname(target))
  const rep = await representations.get(`asset\0${target}`, `${st.mtimeMs}:${st.size}`, async () =>
    createEncodedRepresentation(await readFile(target), {
      compressible: isCompressibleContentType(contentType),
    }),
  )
  sendRepresentation(req, res, rep, {
    "content-type": contentType,
    "cache-control": IMMUTABLE_CACHE_CONTROL,
  })
}

/** Serve one static file from the ui/ root, injecting the bridge on index.html.
 *  Html revalidates (`no-cache` + strong etag, 304 on a match); other files
 *  keep `no-store`. Both negotiate `accept-encoding`. */
/** True when `target` (inside `uiRoot`) has a dot-prefixed path segment, other than `.well-known`. */
export function isHiddenStaticPath(uiRoot: string, target: string): boolean {
  const rel = target.slice(uiRoot.length).split(sep).filter(Boolean)
  return rel.some(seg => seg.startsWith(".") && seg !== ".well-known")
}

async function serveStatic(
  uiRoot: string,
  urlPath: string,
  bridgeScript: string,
  req: IncomingMessage,
  res: ServerResponse,
  representations: RepresentationCache,
): Promise<void> {
  // Resolve against the ui/ root and verify the result stays inside it
  // (defense-in-depth against `..` traversal).
  const safeName = urlPath.split("?")[0] ?? "/"
  const index = safeName === "/" || safeName === "" ? "index.html" : safeName
  const target = resolve(uiRoot, "." + normalize("/" + index).replace(/^\/+/, "/"))
  if (target !== uiRoot && !target.startsWith(uiRoot + sep)) {
    res.writeHead(403, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "forbidden", path: safeName }))
    return
  }

  // Never serve dotfiles or dot-directories (`.agentproto/`, `.git`, `.env`,
  // the access token file): when the UI root is the app dir itself (a
  // single-file `ui.path: index.html`) they sit under it. `.well-known` stays.
  if (isHiddenStaticPath(uiRoot, target)) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found", path: safeName }))
    return
  }

  let st
  try {
    st = await stat(target)
  } catch {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found", path: safeName }))
    return
  }
  if (st.isDirectory()) {
    // Directory listing → the ui/ conventional entry point.
    if (urlPath.endsWith("/") || urlPath === "") {
      return serveStatic(
        uiRoot,
        (safeName.replace(/\/+$/, "") || "") + "/index.html",
        bridgeScript,
        req,
        res,
        representations,
      )
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found", path: safeName }))
    return
  }

  const mime = appUiContentType(extname(target))
  const isHtml = (index as string).endsWith(".html") || (index as string).endsWith(".htm")
  const stamp = `${st.mtimeMs}:${st.size}`
  if (isHtml) {
    const rep = await representations.get(`html\0${target}`, stamp, async () =>
      htmlRepresentation(injectBridge(await readFile(target, "utf8"), bridgeScript)),
    )
    sendRepresentation(req, res, rep, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
    })
    return
  }
  const rep = await representations.get(`file\0${target}`, stamp, async () =>
    createEncodedRepresentation(await readFile(target), { compressible: isCompressibleContentType(mime) }),
  )
  sendRepresentation(req, res, rep, { "content-type": mime, "cache-control": "no-store" })
}

function htmlRepresentation(html: string): EncodedRepresentation {
  return createEncodedRepresentation(Buffer.from(html, "utf8"), { compressible: true })
}

/**
 * Inject the standalone bridge `<script>` right after the earliest structural
 * opening tag (`<head>`/`<body>`/`<html>`), falling back to prepending, so the
 * bridge is defined before any app script runs.
 *
 * Deliberately NOT anchored on the first `</head>` match: a single-file app
 * bundle (e.g. a Vite build) can inline its whole JS payload as a string
 * literal before the real `</head>`, and that payload can itself contain the
 * literal text `</head>` (e.g. a CSP-injection helper building a `<head>...
 * </head>` fallback string). Matching the first `</head>` in the raw HTML
 * text lands the bridge inside that JS string instead of the document head,
 * breaking the page. Mirrors `injectAfterStructuralTag` in
 * `packages/runtime/src/apps/ui-apps.ts`, which the daemon's own
 * `/apps/:appId/ui` route already relies on for the same reason. The tag
 * name must be followed by a space or `>`, so `<header>` is not taken for
 * `<head>`.
 */
export function injectBridge(html: string, bridgeScript: string): string {
  for (const tag of ["head", "body", "html"]) {
    const match = html.match(new RegExp(`<${tag}(?:\\s[^>]*)?/?>`, "i"))
    if (match?.index !== undefined) {
      const insertAt = match.index + match[0].length
      return html.slice(0, insertAt) + bridgeScript + html.slice(insertAt)
    }
  }
  return bridgeScript + html
}

/** The standalone bridge injected into served index.html. */
export function buildBridgeScript(route: string): string {
  return `<script>
(function () {
  if (window.McpApp) return;
  var ROUTE = ${JSON.stringify(route)};
  // One id per callTool, minted once before the send: a resend by the browser after a dropped connection carries the same one, a second click mints another.
  function newRequestId() {
    var id = "";
    try {
      var bytes = new Uint8Array(16);
      (window.crypto || window.msCrypto).getRandomValues(bytes);
      for (var i = 0; i < bytes.length; i++) id += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    } catch (_) { id = ""; }
    // A page with no crypto still gets an id, unique enough for one caller's retries.
    while (id.length < 32) id += Math.floor(Math.random() * 16).toString(16);
    return id;
  }
  window.McpApp = {
    connect: function () {
      return Promise.resolve({
        callTool: function (name, args) {
          return fetch(ROUTE, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: name, args: args || {}, requestId: newRequestId() })
          }).then(function (res) {
            return res.json().catch(function () {
              throw new Error("tool-call failed: HTTP " + res.status);
            }).then(function (body) {
              if (!res.ok) throw new Error((body && (body.message || body.error)) || ("tool-call failed: HTTP " + res.status));
              return body;
            });
          });
        },
        updateModelContext: function () {
          return Promise.resolve({});
        },
        callAppTool: function () { return Promise.reject(new Error("callAppTool: a cross-app call needs the daemon's own /apps/:appId/ui route, which checks the declaration; app serve cannot, so nothing is sent.")); },
        openLink: function (url) {
          window.open(url, "_blank");
          return Promise.resolve({});
        },
        onTeardown: function (cb) {
          window.addEventListener("beforeunload", cb);
        }
      });
    }
  };
})();
</script>
`
}

/** The bridge policy from `--host` and `--allow-origin` (plus the host's `AGENTPROTO_PUBLIC_URL`). */
export function resolveBridgePolicy(listenHost: string, allowOrigin: readonly string[] | undefined): BridgeOriginPolicy | { error: string } {
  const parsed = parseAllowOrigins(allowOrigin ?? [])
  if ("error" in parsed) return parsed
  const pub = publicUrlOrigin()
  const origins = pub !== undefined && !parsed.origins.includes(pub) ? [...parsed.origins, pub] : parsed.origins
  return { listenHost, allowOrigins: origins }
}

/** Where a generated access token lives by default: the daemon state dir, never the app dir (which can be a served docroot or a git checkout). */
function defaultAccessTokenFile(key: string): string {
  const home = agentprotoHome()
  return join(home, "app-serve", `${createHash("sha256").update(key).digest("hex").slice(0, 16)}.token`)
}

/** A token file that cannot be read or created is a clean exit, not a crash. */
function accessTokenFailure(err: unknown): number {
  process.stderr.write(
    `agentproto app serve: cannot set up the access token: ${err instanceof Error ? err.message : String(err)}\n`,
  )
  return 1
}

/** Tell the operator how a non-loopback serve is protected (never prints the token). */
function reportAccess(access: ResolvedAccessToken, listenHost: string): void {
  if (access.source === "none") {
    if (!isLoopbackHostName(listenHost)) {
      process.stderr.write(
        `agentproto app serve: --insecure-no-auth: tool calls on ${listenHost} are open to anyone who can reach it.\n`,
      )
    }
    return
  }
  if (access.source === "generated") {
    process.stderr.write(
      `agentproto app serve: tool calls and uploads need an access token; one was generated in ${access.file} ` +
        `(mode 0600). Open the page once with ?t=<token>, or send it as "Authorization: Bearer <token>".\n`,
    )
  } else {
    process.stderr.write(
      `agentproto app serve: tool calls and uploads need an access token (from ${access.source === "env" ? "AGENTPROTO_APP_SERVE_TOKEN" : access.file}).\n`,
    )
  }
}

/**
 * What the suggested re-run command repeats. The token file is resolved the way
 * `resolveAccessToken` resolves it. `--insecure-no-auth` is left out on purpose:
 * the command listens beyond loopback, where it would open the tool calls.
 */
function rerunArgs(
  target: readonly string[],
  tokenFileFlag: string | undefined,
  allowOrigin: readonly string[] | undefined,
): Pick<E2bHintInput, "serveArgs" | "tokenFile" | "allowOrigins"> {
  const tokenFile = tokenFileFlag === undefined ? undefined : resolve(process.cwd(), expandHome(tokenFileFlag))
  return {
    ...(tokenFile !== undefined ? { tokenFile } : {}),
    ...(allowOrigin !== undefined ? { allowOrigins: allowOrigin } : {}),
    serveArgs: [
      ...target,
      ...(tokenFile !== undefined ? ["--access-token-file", tokenFile] : []),
      ...(allowOrigin ?? []).flatMap(origin => ["--allow-origin", origin]),
    ],
  }
}

/** Inside an E2B sandbox, say how the server is reached from outside it. */
function reportE2b(port: number, reach: Omit<E2bHintInput, "port">): void {
  const hint = e2bHint({ port, ...reach })
  if (hint) process.stderr.write(hint)
}

/** Parse `--port <n>`: a validated port number, `undefined` when absent, or a
 *  message when invalid (caller prints it). */
function parsePortOpt(port: string | undefined): number | undefined | string {
  if (typeof port !== "string" || port.length === 0) return undefined
  const p = Number(port)
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    return `invalid --port '${port}' (must be 1–65535).`
  }
  return p
}

/**
 * Remote branch of `app serve` — host a MCP-Apps `ui://` dashboard sourced
 * from a REMOTE MCP server instead of a local app dir.
 *
 * Differences from the local path:
 *   - The MCP client (carrying the Authorization header when a token was
 *     given) targets the remote server, not `resolveDaemonMcpUrl()`.
 *   - The HTML comes from `readResource` of the `ui://<appId>` resource —
 *     there is no local `ui/` dir, no disk read, and no APP.md (so no
 *     `ui.tools` allowlist: every tool the remote server exposes is
 *     forwarded; the loopback bind is the safety gate). Uploads are not
 *     wired (there is no local app dir to land files in).
 *   - No APP.md `ui.port` hint: `--port` or auto-assign applies.
 */
async function runAppServeRemote(
  values: {
    port?: string
    host?: string
    json?: boolean
    "remote-mcp-url"?: string
    "remote-mcp-auth"?: string
    "remote-app-id"?: string
    "access-token-file"?: string
    "insecure-no-auth"?: boolean
    "allow-origin"?: string[]
  },
  remote: RemoteMcpTarget,
  positionals: readonly string[],
): Promise<number> {
  // Priority: --remote-app-id flag > env var (already folded into `remote`)
  // > the first non-dir positional (parseArgs' positionals — NOT a raw-args
  // scan, which would mistake an option's value for the appId).
  const posAppId = positionals.find((a) => a !== "." && !a.startsWith("."))
  const appId = looseString(values["remote-app-id"]) ?? remote.appId ?? posAppId
  if (!appId) {
    process.stderr.write(
      `agentproto app serve: remote mode needs an app id — pass ` +
        `--remote-app-id <appId> (or a positional <appId>).\n${USAGE}\n`,
    )
    return 2
  }
  const resourceUri = resolveRemoteAppResourceUri(appId)

  const listenHost = resolveListenHost(values.host)
  const bridgePolicy = resolveBridgePolicy(listenHost, values["allow-origin"])
  if ("error" in bridgePolicy) {
    process.stderr.write(`agentproto app serve: ${bridgePolicy.error}\n`)
    return 2
  }
  if (values.host !== undefined) {
    process.stderr.write(
      `agentproto app serve: warning: --host ${listenHost} exposes the ` +
        `tool-call bridge beyond loopback. Make sure this is intentional.\n`,
    )
  }

  const parsedPort = parsePortOpt(values.port)
  if (typeof parsedPort === "string") {
    process.stderr.write(`agentproto app serve: ${parsedPort}\n`)
    return 2
  }

  const access = await resolveAccessToken({
    host: listenHost,
    ...(looseString(values["access-token-file"]) !== undefined
      ? { tokenFile: resolve(process.cwd(), expandHome(looseString(values["access-token-file"])!)) }
      : {}),
    insecureNoAuth: values["insecure-no-auth"] === true,
    defaultFile: defaultAccessTokenFile(`remote:${remote.url}:${appId}`),
  }).catch(accessTokenFailure)
  if (typeof access === "number") return access
  reportAccess(access, listenHost)

  const getClient = createDaemonMcpClientGetter(remote.url, "agentproto-app-serve", {
    authToken: remote.authToken,
  })

  // Fetch the dashboard HTML through the remote server's resource-read
  // mechanism — the remote twin of reading ui/index.html off disk. Fetched
  // once at startup; re-run `app serve` to pick up server-side changes.
  const client = await getClient().catch((err) => {
    process.stderr.write(
      `agentproto app serve: could not connect to the remote MCP server ` +
        `(${remote.url}): ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return null
  })
  if (!client) return 1
  const html = await readRemoteAppHtml(client, resourceUri)
  if (html === null) {
    process.stderr.write(
      `agentproto app serve: the remote MCP server exposed no readable ` +
        `HTML for '${resourceUri}'. Check the app id and that the server ` +
        `advertises this ui:// resource.\n`,
    )
    return 2
  }

  const bridgeScript = buildBridgeScript(TOOL_CALL_PATH)
  const runJson = values.json === true
  // Fetched once, so encoded (and etagged) once.
  const page = htmlRepresentation(injectBridge(html, bridgeScript))

  const server = createServer((req, res) => {
    // Same gate as the local path: only this server's own pages reach the bridge.
    if (gateBridge(req, res, bridgePolicy)) return

    if (access.token !== undefined && enforceAccess(req, res, access.token)) return

    const urlPath = (req.url ?? "/").split("?")[0] ?? "/"
    if (req.method === "POST" && urlPath === TOOL_CALL_PATH) {
      handleToolCallRequest(req, res, getClient, undefined)
      return
    }
    // Single-resource serve: every path (/, /index.html, anything) renders
    // the fetched HTML with the bridge injected. `..` segments are flattened
    // by the inner normalize, matching serveStatic's containment check.
    sendRepresentation(req, res, page, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
    })
  })

  const bind = (port: number): Promise<{ port: number } | { inUse: boolean }> =>
    new Promise((resPromise, rejPromise) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") resPromise({ inUse: true })
        else rejPromise(err)
      }
      server.once("error", onError)
      server.listen(port, listenHost, () => {
        server.off("error", onError)
        const addr = server.address()
        resPromise({ port: addr && typeof addr === "object" ? addr.port : port })
      })
    })

  const bound = await bind(parsedPort ?? 0)
  if ("inUse" in bound) {
    process.stderr.write(
      `agentproto app serve: port ${parsedPort} is already in use.\n`,
    )
    return 1
  }
  return reportListeningRemote(bound.port, runJson, appId, resourceUri, remote.url, {
    listenHost,
    access,
    defaultTokenFile: defaultAccessTokenFile(`remote:${remote.url}:${appId}`),
    // The remote URL and its credential are not repeated: they may be secret.
    ...rerunArgs(
      ["--remote-mcp-url", "<url>", "--remote-app-id", appId],
      looseString(values["access-token-file"]),
      values["allow-origin"],
    ),
  })
}

function reportListeningRemote(
  port: number,
  runJson: boolean,
  appId: string,
  resourceUri: string,
  remoteUrl: string,
  reach: Omit<E2bHintInput, "port">,
): number {
  const url = `http://127.0.0.1:${port}/`
  if (runJson) {
    process.stdout.write(
      JSON.stringify({
        url,
        mode: "remote",
        appId,
        resourceUri,
        daemonMcpUrl: remoteUrl,
      }) + "\n",
    )
  } else {
    process.stdout.write(
      `agentproto app: serving remote app '${appId}' (${resourceUri}) at ${url}\n` +
        `  MCP bridge -> ${remoteUrl}\n` +
        `  (Ctrl-C to stop)\n`,
    )
  }
  reportE2b(port, reach)
  return 0
}

/** `agentproto app serve <appDir> [--port <n>] [--host <addr>] [--json]`. */
export async function runAppServe(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      port: { type: "string" },
      host: { type: "string" },
      app: { type: "string" },
      "remote-mcp-url": { type: "string" },
      "remote-mcp-auth": { type: "string" },
      "remote-app-id": { type: "string" },
      "access-token-file": { type: "string" },
      "insecure-no-auth": { type: "boolean" },
      "allow-origin": { type: "string", multiple: true },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })

  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const remote = resolveRemoteMcpTarget(values)
  if (remote) {
    return runAppServeRemote(
      values as {
        port?: string
        host?: string
        json?: boolean
        "remote-mcp-url"?: string
        "remote-mcp-auth"?: string
        "remote-app-id"?: string
        "access-token-file"?: string
        "insecure-no-auth"?: boolean
        "allow-origin"?: string[]
      },
      remote,
      positionals,
    )
  }

  const appDirArg = positionals[0] ?? "."
  let appDir = resolve(process.cwd(), expandHome(appDirArg))

  // --app <appId> overrides the positional dir — resolve from the installed-app
  // registry instead. This lets users `app install` once then `app serve --app`.
  const appId = values.app as string | undefined
  if (appId !== undefined && appId.length > 0) {
    const resolved = findInstalledAppDir(appId)
    if (!resolved) {
      process.stderr.write(
        `agentproto app serve: no installed app with id '${appId}'.\n` +
          `  Install it first: agentproto app install <dir>\n` +
          `  Or list installed apps: agentproto app list\n`,
      )
      return 2
    }
    appDir = resolved
  }

  const listenHost = resolveListenHost(values.host as string | undefined)
  const bridgePolicy = resolveBridgePolicy(listenHost, values["allow-origin"] as string[] | undefined)
  if ("error" in bridgePolicy) {
    process.stderr.write(`agentproto app serve: ${bridgePolicy.error}\n`)
    return 2
  }
  if (values.host !== undefined) {
    process.stderr.write(
      `agentproto app serve: warning: --host ${listenHost} exposes the ` +
        `tool-call bridge beyond loopback. Make sure this is intentional.\n`,
    )
  }

  // 1. Require a valid .agentproto/APP.md, then resolve the UI root the same
  // way app_install does (APP.md frontmatter ui.path, falling back to the
  // legacy .agentproto/ui/) — both code paths must agree, or an app whose
  // frontmatter points elsewhere installs fine and serves nothing.
  const appMdPath = join(appDir, ".agentproto", "APP.md")
  let uiRoot: string
  let uiPeek: Awaited<ReturnType<typeof peekAppUi>>
  try {
    uiPeek = await peekAppUi(appDir)
    uiRoot = uiPeek ? dirname(uiPeek.path) : join(appDir, ".agentproto", "ui")
  } catch (err) {
    process.stderr.write(`agentproto app serve: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  if (!(await pathExists(appMdPath))) {
    process.stderr.write(
      `agentproto app serve: ${appDir} is not an agentproto app ` +
        `(missing ${appMdPath}).\n${USAGE}\n`,
    )
    return 2
  }
  // Build the bundle first when `ui.build` is declared and it's missing or
  // stale — same `ensureAppUiBuilt` the daemon runs on `app_install` / first
  // `GET /apps/:appId/ui`, so a repo that declares a build step never has
  // to run it by hand before `app serve` either.
  if (uiPeek) {
    const ensured = await ensureAppUiBuilt({ dir: appDir, uiPath: uiPeek.path, build: uiPeek.build })
    if (!ensured.ok) {
      process.stderr.write(`agentproto app serve: ${ensured.error}\n`)
      return 2
    }
    if (ensured.deferred) process.stderr.write(`agentproto app serve: serving the previous bundle. ${ensured.deferred}\n`)
  }
  if (!(await pathExists(uiRoot))) {
    process.stderr.write(
      `agentproto app serve: ${appDir} has no UI to serve: the resolved UI ` +
        `root '${uiRoot}' does not exist. It comes from APP.md frontmatter ` +
        `'ui.path' (or the default '.agentproto/ui/' when 'ui' is absent) — ` +
        `fix the frontmatter or create the directory.\n${USAGE}\n`,
    )
    return 2
  }

  // Beyond loopback, tool calls and uploads need an access token (the static
  // shell stays open) — see app-serve-auth.ts. Resolved after the app dir is
  // validated, so an invalid dir never leaves a token file behind.
  const access = await resolveAccessToken({
    host: listenHost,
    ...(typeof values["access-token-file"] === "string"
      ? { tokenFile: resolve(process.cwd(), expandHome(values["access-token-file"])) }
      : {}),
    insecureNoAuth: values["insecure-no-auth"] === true,
    defaultFile: defaultAccessTokenFile(appDir),
  }).catch(accessTokenFailure)
  if (typeof access === "number") return access
  reportAccess(access, listenHost)

  // 2. Port resolution: explicit --port > PORT env > declared ui.port > auto-assign.
  let explicitPort: number | undefined
  let declaredPort: number | undefined
  const requested = resolveRequestedPort(
    typeof values.port === "string" ? values.port : undefined,
  )
  if (requested !== undefined) {
    const p = Number(requested.value)
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      process.stderr.write(
        `agentproto app serve: invalid ${requested.source} '${requested.value}' (must be 1–65535).\n`,
      )
      return 2
    }
    explicitPort = p
  } else {
    declaredPort = await readDeclaredUIPort(appDir)
  }

  // 3. The daemon MCP client — connected once, reused across calls.
  const daemonMcpUrl = await resolveDaemonMcpUrl()
  const getClient = createDaemonMcpClientGetter(daemonMcpUrl, "agentproto-app-serve", { guardForeignHome: true })

  // Read the app's ui.tools allowlist. When declared (even empty), only those
  // tools are forwarded; when absent, all tools are permitted (the loopback
  // bind already limits exposure to the local machine).
  const allowedTools = await readDeclaredUITools(appDir)

  // The runner selector is injected alongside the McpApp bridge so a served
  // UI can call window.AgentprotoUI.mountRunnerSelect without hand-rolling
  // its own harness/model picker — same discovery tools (adapter_list/harness_list,
  // harness_preset_list) callDaemonTool always allows above.
  const bridgeScript = buildBridgeScript(TOOL_CALL_PATH) + RUNNER_SELECT_SCRIPT
  const runJson = values.json === true

  // 4. Build the HTTP server.
  const server = createServer(
    createAppServeRequestHandler({
      uiRoot,
      appDir,
      bridgeScript,
      allowedTools,
      getClient,
      bridgePolicy,
      ...(access.token !== undefined ? { accessToken: access.token } : {}),
    }),
  )

  // 5. Bind. Resolves once listening; rejects on a non-EADDRINUSE error.
  const bind = (port: number): Promise<{ port: number } | { inUse: boolean }> =>
    new Promise((resPromise, rejPromise) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") resPromise({ inUse: true })
        else rejPromise(err)
      }
      server.once("error", onError)
      server.listen(port, listenHost, () => {
        server.off("error", onError)
        const addr = server.address()
        resPromise({ port: addr && typeof addr === "object" ? addr.port : port })
      })
    })

  const reach: Omit<E2bHintInput, "port"> = {
    listenHost,
    access,
    defaultTokenFile: defaultAccessTokenFile(appDir),
    ...rerunArgs(
      typeof values.app === "string" ? ["--app", values.app] : [appDir],
      typeof values["access-token-file"] === "string" ? values["access-token-file"] : undefined,
      values["allow-origin"] as string[] | undefined,
    ),
  }

  // Port resolution order: explicit --port > declared ui.port > auto (0).
  if (explicitPort !== undefined) {
    const got = await bind(explicitPort)
    if ("inUse" in got) {
      process.stderr.write(
        `agentproto app serve: port ${explicitPort} is already in use.\n`,
      )
      return 1
    }
    return reportListening(got.port, runJson, appDir, daemonMcpUrl, reach)
  }
  if (declaredPort !== undefined) {
    const got = await bind(declaredPort)
    if ("inUse" in got) {
      // A declared ui.port is a hint — fall back to auto-assign rather than
      // failing the whole serve.
      process.stderr.write(
        `agentproto app serve: port ${declaredPort} is in use, ` +
          `falling back to a free port.\n`,
      )
      const auto = await bind(0)
      return "inUse" in auto
        ? 1
        : reportListening(auto.port, runJson, appDir, daemonMcpUrl, reach)
    }
    return reportListening(got.port, runJson, appDir, daemonMcpUrl, reach)
  }
  const auto = await bind(0)
  return "inUse" in auto
    ? 1
    : reportListening(auto.port, runJson, appDir, daemonMcpUrl, reach)
}

function reportListening(
  port: number,
  runJson: boolean,
  appDir: string,
  daemonMcpUrl: string,
  reach: Omit<E2bHintInput, "port">,
): number {
  const url = `http://127.0.0.1:${port}/`
  if (runJson) {
    process.stdout.write(JSON.stringify({ url, appDir, daemonMcpUrl }) + "\n")
  } else {
    process.stdout.write(
      `agentproto app: serving ${appDir} at ${url}\n` +
        `  MCP bridge -> ${daemonMcpUrl}\n` +
        `  (Ctrl-C to stop)\n`,
    )
  }
  reportE2b(port, reach)
  return 0
}