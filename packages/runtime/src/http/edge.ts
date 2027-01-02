/**
 * What is answered at the edge of the daemon, before CORS, `validateHost` and every allowlist.
 *
 * ORDER (each step answers alone or lets the next one look):
 *  1. a request addressed to an MCP App sandbox host is served by the sandbox handler alone;
 *  2. a request that carries a sandbox origin is refused (403);
 *  3. `apps.isolated` present but invalid: every `/apps/*` page and route answers 503 naming the setting;
 *  4. a request addressed to the host of an app served on its own origin (`<label>.localhost:<the port the request arrived on>`, from a direct loopback request):
 *     only the routes of THAT app go on (page, assets, manifest, icons, tool-call, link-auth, external-blob, and the three POSTs of a device grant
 *     `device-grant/request|exchange|revoke`), with that origin and no other as `Origin`;
 *     plus, for a required panel only, the exact GET paths it declared (`OWN_ORIGIN_PANEL_READS`), on proof of the same origin;
 *     everything else (another app, `/mcp`, `/approvals`, `/sessions`, `?crossApp=`) is refused here. A request that goes on is marked: the later
 *     host and origin checks are written to let a marked request through, and only a marked one (`edgeVetted`);
 *  5. a request to the usual host for an app served on its own origin: its page redirects to its host; its device-grant routes are refused (they exist
 *     on the app's own host only); its tool routes refuse any `Origin` but its own
 *     and, with no `Origin`, accept only a proven operator (`kind === "operator"` of `operator-proof/caller.ts`: not a claim, an anonymous call,
 *     a session, a scope or a paired device); from a tunnel or a proxy nothing of it is served;
 *     (`/open/telegram…`, the owner opening, is not in that list: for an isolated app it is refused on both hosts, as the owner opening refuses an isolated app);
 *  6. anything else goes on to CORS, then `validateHost`, then `guardBrowserOrigin`, exactly as before.
 * `validateHost`, `guardBrowserOrigin` and `approvals.webOrigins` are not widened: the origin of such an app is never allowlisted, so it cannot
 * sign a decision, and a host that is not in the table is still refused by `validateHost`.
 */

import { realpathSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { basename, dirname, resolve as resolvePath, sep } from "node:path"

import { canonicalAppId, resolveInstalledAppId } from "@agentproto/apps"

import { labelTable, labelOfApp, type IsolationSetting } from "../apps/isolated/settings.js"
import { parseAppUiPagePath } from "../apps/ui-page-path.js"
import { OWN_ORIGIN_PANEL_APPS, OWN_ORIGIN_PANEL_POSTS, OWN_ORIGIN_PANEL_READS, OWN_ORIGIN_PANEL_READ_PATTERNS, resolveBuiltinPanelUi } from "../apps/builtin-apps.js"
import { consumerAppOf } from "../tools/exposed-tools-policy.js"
import { markRequestApp } from "../apps/device-grant/request-app.js"
import { currentCallerProof } from "../operator-proof/context.js"
import { isLoopbackDirect } from "../operator-proof/loopback.js"
import type { McpAppSandbox } from "../sandbox/mcp-app.js"
import { canonName, splitHost } from "./host-label.js"

/** What the HTTP server is told about apps served on their own origin. */
export interface IsolationInput {
  setting: IsolationSetting
  /** Apps that must be served on their own origin whatever the setting says. Default `OWN_ORIGIN_PANEL_APPS`. */
  required?: readonly string[]
  /** Per panel in `required`: the exact paths it may read on its own host outside `/apps/<id>/…` (GET). Default `OWN_ORIGIN_PANEL_READS`. */
  reads?: Readonly<Record<string, readonly string[]>>
  /** Per panel in `required`: the reads whose path carries an ID, one path segment each. Default `OWN_ORIGIN_PANEL_READ_PATTERNS`. */
  readPatterns?: Readonly<Record<string, readonly RegExp[]>>
  /** Per panel in `required`: the exact paths it may call with POST on its own host, from its own origin. Default `OWN_ORIGIN_PANEL_POSTS`. */
  posts?: Readonly<Record<string, readonly string[]>>
  /** The id an app is served under (an old name resolves to the installed id). Default: the id as it is. */
  canonical?: (id: string) => string
  /** Is this id an app of the daemon (installed or built-in)? Default: none is. */
  known?: (id: string) => boolean
  /** The app a run belongs to (`app_status`, `app_stop`), when the registry knows the run. */
  appOfRun?: (runId: string) => string | undefined
  /** The installed apps that own a workflow with this id (`workflow_start`). */
  appsOfWorkflow?: (workflowId: string) => readonly string[]
  /** The installed app whose own agent runs the session of this record (`consumerAppOf`). */
  agentApp?: (meta: Readonly<Record<string, string>> | undefined) => string | undefined
  /** The installed apps whose folder is this one, is inside it or contains it, by real path (`app_tunnel`). */
  appsOfDir?: (dir: string) => readonly string[]
}

/** The real path of a folder, or its resolved path when it cannot be read: a trailing `/`, a link or a relative path name the same folder. */
function realOf(p: string): string {
  const abs = resolvePath(p)
  // A path that does not exist (yet) is the real path of its closest existing parent plus what follows: `/var` and `/private/var` name one folder.
  for (let cur = abs, rest = ""; ; ) {
    try { return realpathSync(cur) + rest } catch { /* go up */ }
    const up = dirname(cur)
    if (up === cur) return abs
    rest = `${sep}${basename(cur)}${rest}`
    cur = up
  }
}
/** Whether two paths name the same folder (a trailing `/`, a link or a relative spelling does not change that). */
export const sameFolder = (a: string, b: string): boolean => realOf(a) === realOf(b)
/** Two folders are related when one is the other or holds the other: a parent that is served exposes what is in it. */
function related(a: string, b: string): boolean {
  const x = realOf(a), y = realOf(b)
  const within = (outer: string, inner: string): boolean => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep)
  return within(x, y) || within(y, x)
}

/** The input with the daemon's own reading of app ids (`resolveInstalledAppId`, as the routes use) and of which ids are apps. */
export function isolationInputOf(registry: { getApp(id: string): { appId?: string } | undefined; getRun?(id: string): { appId: string } | undefined; listApps?(): readonly { appId: string; dir: string; agents?: readonly { path: string }[] }[] }, input: IsolationInput): IsolationInput {
  return {
    ...input,
    appOfRun: id => registry.getRun?.(id)?.appId,
    appsOfWorkflow: id => (registry.listApps?.() ?? []).filter(a => (a as { workflows?: readonly { id: string }[] }).workflows?.some(w => w.id === id)).map(a => a.appId),
    appsOfDir: dir => (registry.listApps?.() ?? []).filter(a => related(dir, a.dir)).map(a => a.appId),
    agentApp: meta => consumerAppOf(registry, meta)?.appId,
    canonical: id => resolveInstalledAppId(registry, id) ?? canonicalAppId(id),
    known: id => registry.getApp(id) !== undefined || resolveBuiltinPanelUi(id, "http://daemon.invalid") !== undefined,
  }
}

interface Isolation {
  invalid?: string
  /** Host label -> the id as listed. */
  byLabel: ReadonlyMap<string, string>
  ids: readonly string[]
  /** The ids the operator's setting lists, with no required panel: what "an app is isolated" means for a check that closes on doubt. */
  ofSetting: readonly string[]
  /** Canonical panel id -> the exact paths it reads on its own host. Only the ids that are required panels. */
  reads: ReadonlyMap<string, readonly string[]>
  /** The same, as patterns, for the reads that carry an ID. Only the ids that are required panels. */
  readPatterns: ReadonlyMap<string, readonly RegExp[]>
  /** The same, for the exact POST paths. */
  posts: ReadonlyMap<string, readonly string[]>
  canonical: (id: string) => string
  known: (id: string) => boolean
}

const built = new WeakMap<object, Isolation>()
/** Requests the edge let through to an app's own routes on its own host. */
const vetted = new WeakMap<IncomingMessage, string>()
/** The subset of `vetted` that is a declared panel read (exact path, GET, same origin) on the host of its panel. */
const vettedReads = new WeakSet<IncomingMessage>()
/** The subset of `vetted` that is a declared panel POST (exact path, own origin) on the host of its panel. */
const vettedPosts = new WeakSet<IncomingMessage>()
/** Requests on the usual host with no `Origin` that must prove an operator once their body is read. */
const needsOperator = new WeakSet<IncomingMessage>()

const EMPTY: IsolationInput = { setting: { state: "ok", ids: [] } }

function isolationOf(input: IsolationInput | undefined): Isolation {
  const key = input ?? EMPTY
  const have = built.get(key)
  if (have) return have
  const required = input?.required ?? OWN_ORIGIN_PANEL_APPS
  const setting = input?.setting ?? { state: "ok" as const, ids: [] }
  const ids = [...new Set([...required, ...(setting.state === "ok" ? setting.ids : [])])]
  const table = labelTable(ids)
  const canonical = input?.canonical ?? ((id: string) => id)
  const reads = new Map<string, readonly string[]>()
  for (const [id, paths] of Object.entries(input?.reads ?? OWN_ORIGIN_PANEL_READS)) {
    if (required.some(r => canonical(r) === canonical(id))) reads.set(canonical(id), paths)
  }
  const readPatterns = new Map<string, readonly RegExp[]>()
  for (const [id, patterns] of Object.entries(input?.readPatterns ?? OWN_ORIGIN_PANEL_READ_PATTERNS)) {
    if (required.some(r => canonical(r) === canonical(id))) readPatterns.set(canonical(id), patterns)
  }
  const posts = new Map<string, readonly string[]>()
  for (const [id, paths] of Object.entries(input?.posts ?? OWN_ORIGIN_PANEL_POSTS)) {
    if (required.some(r => canonical(r) === canonical(id))) posts.set(canonical(id), paths)
  }
  const out: Isolation = {
    ...(setting.state === "invalid" ? { invalid: setting.reason } : table.state === "invalid" ? { invalid: table.reason } : {}),
    byLabel: table.state === "ok" ? table.byLabel : new Map(),
    ids,
    // A required panel the operator also wrote in the setting is still a panel: it is not counted here (it stays in `ids`, on its own host).
    ofSetting: setting.state === "ok" ? setting.ids.filter(id => !required.some(r => canonical(r) === canonical(id))) : [],
    reads,
    readPatterns,
    posts,
    canonical,
    known: input?.known ?? (() => false),
  }
  built.set(key, out)
  return out
}

/** The apps served on an origin of their own, the required ones included: the one list the edge acts on. */
export const isolatedIdsOf = (input: IsolationInput | undefined): readonly string[] => isolationOf(input).ids

/**
 * The apps the operator's setting lists, WITHOUT the required panels. A check that closes "when in doubt" while some app is isolated counts these only:
 * a required panel cannot be installed and has no data, routine or workflow, so its presence must not close anything for the others. A check that names
 * one app (`isolatedTargetOf`, `isRequiredPanel`) covers both.
 */
export const settingIdsOf = (input: IsolationInput | undefined): readonly string[] => isolationOf(input).ofSetting

/**
 * The doors' view of the setting: is this app one served on its own origin? `listed` is the id as the setting lists it, `invalid` the
 * reason when the setting could not be read (no app can then be told from another).
 */
export function isolatedTargetOf(input: IsolationInput | undefined, id: string): { listed: string } | { invalid: string } | undefined {
  const iso = isolationOf(input)
  if (iso.invalid !== undefined) return { invalid: iso.invalid }
  const listed = iso.ids.find(l => iso.canonical(l) === iso.canonical(id))
  return listed === undefined ? undefined : { listed }
}
/** Is this id one of the panels that must be served on their own origin (`OWN_ORIGIN_PANEL_APPS`, or the input's `required`)? */
export const isRequiredPanel = (input: IsolationInput | undefined, id: string): boolean => {
  const iso = isolationOf(input)
  return (input?.required ?? OWN_ORIGIN_PANEL_APPS).some(r => iso.canonical(r) === iso.canonical(id))
}
export const isolationInvalid = (input: IsolationInput | undefined): boolean => isolationOf(input).invalid !== undefined
export const canonicalOf = (input: IsolationInput | undefined, id: string): string => isolationOf(input).canonical(id)
export const appOfRunIn = (input: IsolationInput | undefined, runId: string): string | undefined => input?.appOfRun?.(runId)
export const appsOfWorkflowIn = (input: IsolationInput | undefined, id: string): readonly string[] => input?.appsOfWorkflow?.(id) ?? []
export const appsOfDirIn = (input: IsolationInput | undefined, dir: string): readonly string[] => input?.appsOfDir?.(dir) ?? []
export const agentAppIn = (input: IsolationInput | undefined, meta: Readonly<Record<string, string>> | undefined): string | undefined => {
  const app = input?.agentApp?.(meta)
  return app === undefined ? undefined : canonicalOf(input, app)
}
export const isKnownIn = (input: IsolationInput | undefined, id: string): boolean => isolationOf(input).known(canonicalOf(input, id))
export const ownOrigin = (id: string, port: number): string => `http://${labelOfApp(id)}.localhost:${port}`
const refuse = (res: ServerResponse, status: number, error: string, message: string, extra: Record<string, unknown> = {}): true => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify({ error, message, ...extra }))
  return true
}

/** What a browser shows for a page of an app that opens on this machine only. It names nothing of the app: no id, no label, no route. */
const OFF_HOST_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>This app opens on your Mac</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}}h1{font-size:1.4rem}</style></head>
<body><h1>This app opens on your Mac</h1><p>It cannot be shown from this address. Open it on the Mac where it is installed.</p></body></html>
`

/** True for a request a browser makes to open a page: GET or HEAD asking for HTML, on the page of an app (not its assets, icons, manifest or tool routes). */
const isPageNavigation = (req: IncomingMessage, rest: string): boolean => {
  if (req.method !== "GET" && req.method !== "HEAD") return false
  const accept = req.headers.accept
  if (typeof accept !== "string" || !/text\/html/i.test(accept)) return false
  return (rest === "/ui" || rest === "/ui/" || rest.startsWith("/ui/")) && !rest.startsWith("/ui/assets/") && permitted(rest) === "page"
}

/** The answer for an app that is served on this machine only, asked for from elsewhere: a short page for a navigation, the usual JSON for anything else. The code stays in `x-agentproto-refusal`. */
const refuseOffHost = (req: IncomingMessage, res: ServerResponse, error: string, message: string, rest: string | undefined): true => {
  if (rest === undefined || !isPageNavigation(req, rest)) return refuse(res, 403, error, message)
  res.writeHead(403, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-agentproto-refusal": error,
  })
  res.end(req.method === "HEAD" ? undefined : OFF_HOST_PAGE)
  return true
}

/**
 * The one reading of a path under `/apps/`: every id the paths of the routes could take from it (each prefix of the path, the way the server's
 * own patterns can: a longer id wins there, a shorter one elsewhere), with what follows that id. The edge acts on ALL of them, never on one.
 */
function appPrefixes(path: string): Array<{ id: string; rest: string }> {
  if (!path.startsWith("/apps/") && path !== "/apps") return []
  const segments = path.slice("/apps/".length).split("/")
  const out: Array<{ id: string; rest: string }> = []
  for (let i = 1; i <= segments.length; i++) {
    let id: string
    try { id = decodeURIComponent(segments.slice(0, i).join("/")) } catch { continue }
    if (id !== "") out.push({ id, rest: i === segments.length ? "" : `/${segments.slice(i).join("/")}` })
  }
  return out
}

type Allowed = "page" | "tool" | "grant" | undefined
const SUB = /^[A-Za-z0-9._-]{1,64}$/
/** The three routes of a device grant: POST, from the app's own origin, on the app's own host only. */
const DEVICE_GRANT_ROUTES: readonly string[] = ["/device-grant/request", "/device-grant/exchange", "/device-grant/revoke"]
/** What follows the id of an isolated app, if the edge permits it: its page (the server's own page grammar), manifest, icons, its three tool routes and the three device-grant routes. */
function permitted(rest: string): Allowed {
  if (rest === "/tool-call" || rest === "/link-auth" || rest === "/external-blob") return "tool"
  if (DEVICE_GRANT_ROUTES.includes(rest)) return "grant"
  if (rest === "/manifest.webmanifest") return "page"
  if (rest === "/ui" || rest === "/ui/" || rest.startsWith("/ui/")) return parseAppUiPagePath(`/apps/x${rest}`) !== undefined || /^\/ui\/assets\/[A-Za-z0-9._-]{1,128}$/.test(rest) ? "page" : undefined
  const m = /^\/icons\/(.+)$/.exec(rest)
  if (!m) return undefined
  const parts = m[1]!.split("/")
  return parts.length <= 4 && parts.every(p => SUB.test(p) && !/^\.+$/.test(p)) ? "page" : undefined
}

/** `Host` is one of the daemon's own loopback names with the port the request arrived on. */
function usualHost(req: IncomingMessage): boolean {
  const h = splitHost(req.headers.host)
  return h !== null && h.port === String(req.socket?.localPort) && ["127.0.0.1", "localhost", "[::1]"].includes(canonName(h.name))
}

/** The app whose own host this request is addressed to: the port the request arrived on, one label, a table entry. */
function hostApp(req: IncomingMessage, iso: Isolation): { id: string; direct: boolean; port: number } | undefined {
  const h = splitHost(req.headers.host)
  const port = req.socket?.localPort
  if (!h || port === undefined || h.port !== String(port)) return undefined
  const name = canonName(h.name)
  if (!name.endsWith(".localhost")) return undefined
  const id = iso.byLabel.get(name.slice(0, -".localhost".length))
  return id === undefined ? undefined : { id, direct: isLoopbackDirect(req), port }
}

/** `Host` is a name under `.localhost` with the port the request arrived on (an app's own host, whether or not the table can be read). */
function onLocalhostName(req: IncomingMessage): boolean {
  const h = splitHost(req.headers.host)
  return h !== null && h.port === String(req.socket?.localPort) && canonName(h.name).endsWith(".localhost")
}

/** What follows the own app's id in the path, when exactly that app is named; undefined when another app of the daemon could be read from the path too. */
const ownRest = (iso: Isolation, prefixes: readonly { id: string; rest: string }[], ownId: string): string | undefined => {
  const mine = iso.canonical(ownId)
  const hit = prefixes.find(p => iso.canonical(p.id) === mine)
  return hit && !prefixes.some(p => iso.canonical(p.id) !== mine && iso.known(iso.canonical(p.id))) ? hit.rest : undefined
}
/** Is this raw path one that some panel declared as a read? */
const isPanelReadPath = (iso: Isolation, path: string): boolean =>
  [...iso.reads.values(), ...iso.posts.values()].some(paths => paths.includes(path)) ||
  [...iso.readPatterns.values()].some(patterns => patterns.some(re => re.test(path)))

/**
 * Steps 1 to 5 above. True when the request was answered here.
 */
export function serveEdge(req: IncomingMessage, res: ServerResponse, mcpSandbox: McpAppSandbox, input: IsolationInput | undefined): boolean {
  const sandboxKind = mcpSandbox.classifyHost(req.headers.host)
  if (sandboxKind) {
    mcpSandbox.handle(req, res, sandboxKind)
    return true
  }
  if (mcpSandbox.isSandboxRequest(req)) {
    res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify({ error: "forbidden_sandbox_origin", message: "MCP App sandbox origins are never trusted by the daemon." }))
    return true
  }
  const iso = isolationOf(input)
  const url = req.url ?? "/"
  const path = url.split("?")[0] ?? "/"
  const prefixes = appPrefixes(path)
  const appRoute = prefixes.length > 0 && /\/(ui|manifest\.webmanifest|icons|tool-call|link-auth|external-blob|device-grant|open)(\/|$)/.test(path)
  // The read a panel makes on its own host is refused the same way while the setting cannot be read (only on a `*.localhost` name: the usual host is not asked).
  if (iso.invalid !== undefined && (appRoute || (onLocalhostName(req) && isPanelReadPath(iso, path)))) {
    return refuse(res, 503, "apps_isolated_setting_invalid", `the setting apps.isolated is not valid, so apps are not served: ${iso.invalid}`, { setting: "apps.isolated" })
  }
  const isolatedIds = new Set(iso.ids.map(iso.canonical))
  const crossTarget = (() => { try { return new URL(url, "http://daemon.invalid").searchParams.get("crossApp") } catch { return null } })()
  const crossIsolated = crossTarget !== null && crossTarget !== "" && isolatedIds.has(iso.canonical(crossTarget))
  const own = hostApp(req, iso)
  if (own) {
    if (!own.direct) return refuseOffHost(req, res, "app_isolated_unreachable", "an app served on its own origin is reachable only from this machine, directly", ownRest(iso, prefixes, own.id))
    const ownId = iso.canonical(own.id)
    const hit = prefixes.find(p => iso.canonical(p.id) === ownId)
    const route = hit ? permitted(hit.rest) : undefined
    // Another prefix of the path that is an app of the daemon would be read by the server as that app: not served here.
    const ambiguous = prefixes.some(p => iso.canonical(p.id) !== ownId && iso.known(iso.canonical(p.id)))
    const mine = ownOrigin(own.id, own.port)
    const origin = req.headers.origin
    // The one thing served outside `/apps/<id>/…`: a read the panel of this host declared (exact path, GET, same origin). Judged for THIS host's app only.
    if (!hit && crossTarget === null && prefixes.length === 0 && iso.posts.get(ownId)?.includes(path) === true && req.method === "POST") {
      // A POST of the panel's own page: the browser sets `Origin` and a page cannot forge it, so only the panel's own origin passes.
      if (origin !== mine) return refuse(res, 403, "forbidden_origin", "a call of the panel of this origin must come from that origin")
      vetted.set(req, mine)
      vettedPosts.add(req)
      return false
    }
    const declaredRead = iso.reads.get(ownId)?.includes(path) === true || (iso.readPatterns.get(ownId) ?? []).some(re => re.test(path))
    if (!hit && crossTarget === null && prefixes.length === 0 && declaredRead) {
      if (req.method !== "GET") return refuse(res, 403, "forbidden_isolated_route", "this origin serves the reads its panel declared with GET only")
      // A browser sends no `Origin` on a GET of the same origin; it says `Sec-Fetch-Site: same-origin`. A foreign `Origin`, or neither, is refused.
      if (origin !== undefined ? origin !== mine : req.headers["sec-fetch-site"] !== "same-origin") return refuse(res, 403, "forbidden_origin", "a read of the panel of this origin must come from that origin")
      vetted.set(req, mine)
      vettedReads.add(req)
      return false
    }
    if (!hit || !route || ambiguous || crossTarget !== null) return refuse(res, 403, "forbidden_isolated_route", "this origin serves the routes of its own app only")
    if (route === "grant") {
      // A device grant is asked, exchanged and revoked by the app's own page: POST, and the browser's `Origin` of this host, nothing else.
      if (req.method !== "POST") return refuse(res, 405, "method_not_allowed", "a device-grant route is called with POST")
      if (origin !== mine) return refuse(res, 403, "forbidden_origin", "a device grant is asked from the app's own origin only")
    } else if (route === "tool" && req.method !== "GET") {
      // The browser sets `Origin` on a POST and a page cannot forge it. No proof of an operator is valid on this host (its name is not a loopback name).
      if (origin !== mine) return refuse(res, 403, "forbidden_origin", "a call to the routes of an app served on its own origin must come from that origin")
    } else if (origin !== undefined && origin !== mine) {
      return refuse(res, 403, "forbidden_origin", "this origin serves its own app only to itself")
    } else if (route === "tool" && origin === undefined && req.headers["sec-fetch-site"] !== "same-origin") {
      // A browser sends no `Origin` on a GET of the same origin; it says `Sec-Fetch-Site: same-origin` instead. Anything else is refused.
      return refuse(res, 403, "forbidden_origin", "a read of the data of an app served on its own origin must come from that origin")
    }
    vetted.set(req, mine)
    markRequestApp(req, ownId)
    return false
  }
  const hits = prefixes.filter(p => isolatedIds.has(iso.canonical(p.id)))
  if (hits.length === 0) {
    if (crossIsolated) return refuse(res, 403, "forbidden_isolated_route", "an app served on its own origin is called from its own origin only")
    return false
  }
  // A request addressed to a loopback socket under some other name is `validateHost`'s to refuse, not ours to serve or redirect.
  if (isLoopbackDirect(req) && !usualHost(req)) return false
  if (!isLoopbackDirect(req)) return refuseOffHost(req, res, "app_isolated_not_here", "this app is served on its own origin, which is not available here", hits.length === 1 ? hits[0]!.rest : undefined)
  // Under an isolated app: only what is explicitly permitted goes on, and only when no other reading of the path names another app.
  const hit = hits[0]!
  const route = hits.length === 1 ? permitted(hit.rest) : undefined
  const ambiguous = prefixes.some(p => !isolatedIds.has(iso.canonical(p.id)) && iso.known(iso.canonical(p.id)))
  if (!route || ambiguous) return refuse(res, 403, "forbidden_isolated_route", "this app is served on its own origin; this route is not available here")
  // No proof of any kind opens a device-grant route on the usual host: a grant is asked from the app's own origin only.
  if (route === "grant") return refuse(res, 403, "forbidden_isolated_route", "a device grant is asked on the app's own origin only")
  const listed = iso.ids.find(id => iso.canonical(id) === iso.canonical(hit.id)) ?? hit.id
  const port = req.socket.localPort!
  const target = ownOrigin(listed, port)
  if (route === "page") {
    if (req.method !== "GET" && req.method !== "HEAD") return refuse(res, 405, "method_not_allowed", "the page of an app served on its own origin is read with GET")
    res.writeHead(302, { location: `${target}/apps/${encodeURIComponent(listed)}${hit.rest}${url.includes("?") ? url.slice(url.indexOf("?")) : ""}`, "cache-control": "no-store" })
    res.end()
    return true
  }
  const origin = req.headers.origin
  if (typeof origin === "string" && origin !== "" && origin !== target) return refuse(res, 403, "forbidden_origin", "a call to the routes of an app served on its own origin must come from that origin")
  if (origin === undefined || origin === "") {
    // A GET has no body: the proof is judged now. A POST is judged by its route once the body is read (`operatorProofMissing`).
    if (req.method === "GET" && currentCallerProof()?.kind !== "operator") return refuse(res, 403, "operator_proof_required", "this call needs an operator's proof")
    if (req.method !== "GET") needsOperator.add(req)
  }
  return false
}

/** R1/R2 for WebSocket: a sandbox host, a sandbox Origin or the host of an app served on its own origin never upgrades. */
export function edgeUpgradeRefusal(req: IncomingMessage, mcpSandbox: McpAppSandbox, input: IsolationInput | undefined): "forbidden_sandbox_origin" | "forbidden_isolated_route" | undefined {
  if (mcpSandbox.classifyHost(req.headers.host) || mcpSandbox.isSandboxRequest(req)) return "forbidden_sandbox_origin"
  return hostApp(req, isolationOf(input)) !== undefined ? "forbidden_isolated_route" : undefined
}

/** The request was let through by step 4: it is for the app of its own host. `validateHost` and `guardBrowserOrigin` stand aside for this request only. */
export const edgeVetted = (req: IncomingMessage): boolean => vetted.has(req)
/** The edge let this request through as a read its panel declared, on that panel's own host. True for no other request. */
export const edgeVettedRead = (req: IncomingMessage): boolean => vettedReads.has(req)
/** The edge let this request through as a POST its panel declared, from that panel's own origin, on that panel's own host. True for no other request. */
export const edgeVettedPost = (req: IncomingMessage): boolean => vettedPosts.has(req)

/** True when this request had to prove an operator and, now that its body was read, did not: the route answers 403 itself. */
export function operatorProofMissing(req: IncomingMessage): boolean {
  return needsOperator.has(req) && currentCallerProof()?.kind !== "operator"
}

/** A page served on its own origin may be framed by a proven editor webview only: none of the daemon's other origins, and no web origin. */
export function frameAncestorsFor(req: IncomingMessage, ancestors: readonly string[]): readonly string[] {
  return vetted.has(req) ? ancestors.filter(a => /^[a-z-]+:$/.test(a)) : ancestors
}
