/**
 * App UI serving routes of the HTTP server: the `/apps/:appId/ui` page, the
 * web manifest and install icons, built UI assets, iframe-embed checks and
 * external blob reads, plus the store redirect helpers.
 * Moved verbatim out of `http-server.ts`, which re-exports the public names.
 */
import { createReadStream, existsSync } from "node:fs"
import { readFile, realpath, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { basename, dirname, extname, isAbsolute, join, sep } from "node:path"
import {
  assertExternalPathRealInside,
  isExternalRootGranted,
  realpathExternalRoot,
  resolveExternalPath,
} from "../apps/external.js"
import type { AppRegistry } from "../apps/registry.js"
import { appOperatorEnabled } from "../apps/app-operator.js"
import { edgeVetted } from "./edge.js"
import { framedModeOf } from "../apps/framed/serve.js"
import type { FramedSetting } from "../apps/framed/settings.js"
import { FRAMED_RETIRE_WORKER, FRAMED_SHELL_CSP, buildFramedDocument, buildFramedShell } from "../apps/framed/shell.js"
import { injectStandaloneAppBridge, mcpUiSibling } from "../apps/ui-apps.js"
import { resolveAppUiBuildState } from "../apps/ui-build.js"
import {
  IMMUTABLE_CACHE_CONTROL,
  appUiContentType,
  createEncodedRepresentation,
  createRepresentationCache,
  isCompressibleContentType,
  isValidAppUiAssetName,
  sendRepresentation,
  strongEtag,
  type EncodedRepresentation,
} from "../apps/ui-delivery.js"
import {
  appBasePath,
  appleIconIndex,
  buildAppManifest,
  injectIntoHead,
  installHeadTags,
  readInstallIcon,
  servedInstallIcons,
} from "../apps/ui-install.js"
import { originIsSignedPublicBase } from "../public-origins.js"
import { appUiBridgeTarget, parseAppUiPagePath } from "../apps/ui-page-path.js"
import { renderAppUiBuildingHtml, renderAppUiErrorHtml } from "../apps/ui-placeholder.js"
import { APPROVAL_PAGE_APP_ID, INSTALLED_STORE_APP_ID, STORE_PANEL_APP_ID, resolveBuiltinPanelUi } from "../apps/builtin-apps.js"
import { isValidAppEmbedToken } from "../embed-tokens.js"
import { isSameOriginRequest } from "../apps/link-gate.js"
import { mimeTypeFor } from "../messaging/outbound-adapters.js"
import { resolvePublicBase, resolveRequestHttpBaseUrl } from "../public-origins.js"

/** The daemon's own HTTP origin as seen by THIS request — used to re-bake
 *  live-session's `window.__APP_INIT__.httpBaseUrl` for `GET
 *  /apps/:appId/ui` (see `resolveBuiltinPanelUi`, builtin-apps.ts) rather
 *  than trusting its static snapshot's baked-in default port. Same "assume
 *  http, trust the Host header" shape the daemon already uses to build its
 *  own default origin (`http://127.0.0.1:${port}`, index.ts) — BUT the
 *  daemon is commonly reached through a reverse proxy or tunnel (cloudflared,
 *  ngrok, a VS Code port-forward, …) that terminates TLS and forwards
 *  plain HTTP inward, so `req.headers.host` alone would bake in the wrong
 *  scheme. `AGENTPROTO_PUBLIC_HTTP_ORIGIN` lets the host pin the exact
 *  public origin when it's known ahead of time (short-circuits everything
 *  else); otherwise `X-Forwarded-Proto` is sniffed so a proxied `https`
 *  front door doesn't get rewritten as `http` in the served page. */
export function requestHttpBaseUrl(req: IncomingMessage): string {
  return resolveRequestHttpBaseUrl(req.headers)
}

function publicInstallBase(req: IncomingMessage, base: string): string {
  const { pathPrefix } = resolvePublicBase(req.headers)
  return pathPrefix && !base.startsWith(`${pathPrefix}/`) ? pathPrefix + base : base
}

/** `GET /apps/:appId/ui` — an installed app's `ui.path` html, or (when
 *  `appId` doesn't resolve to an installed app) a builtin panel's html via
 *  `resolveBuiltinPanelUi` — builtins are never persisted to `AppRegistry`
 *  (builtin-apps.ts), so this route would otherwise 404 every one of them.
 *  Either way, the standalone REST bridge is injected so
 *  `window.McpApp.connect()` works with no host iframe (callTool POSTs to
 *  `/apps/:appId/tool-call` via a relative URL that preserves the appId
 *  spelling and any tunnel prefix in the document URL).
 *
 *  Default posture is `frame-ancestors 'self' <frameAncestors>` (defaulting
 *  to `vscode-webview:`, `vscode-file:` and the Telegram Web origins — see
 *  `DEFAULT_FRAME_ANCESTORS`):
 *  standalone means a top-level tab, so embedding is refused by default
 *  EXCEPT from sources that are structurally unforgeable by a hostile web
 *  page. `'self'` covers the daemon framing its own UI; `vscode-webview:`
 *  covers a VS Code webview panel (e.g. the HTTP-iframe app panel) — its
 *  origin is `vscode-webview://<random-uuid>`, a scheme no ordinary web
 *  page can mint; `vscode-file:` covers the VS Code desktop workbench
 *  document that sits ABOVE that webview in the frame-ancestors chain (CSP
 *  checks every ancestor up to the top, not just the immediate parent), a
 *  scheme only the Electron host process can register. That still closes
 *  the drive-by this header exists for: a hostile *web* page iframing the
 *  UI to drive its `tool-call` bridge cannot present any of these sources.
 *  Caveat: the Telegram Web origins are ordinary web origins, not schemes, so
 *  a compromised Telegram Web could frame the page; see the
 *  `DEFAULT_FRAME_ANCESTORS` note in `http-server.ts` for the accepted risk.
 *  `x-frame-options` has no allowlist syntax beyond
 *  `SAMEORIGIN`/`DENY` — it cannot express "self or this one scheme" — so
 *  it is only emitted (as `SAMEORIGIN`) when `frameAncestors` is empty and
 *  the CSP list collapses to plain `'self'`; once any extra source widens
 *  the CSP, XFO is omitted rather than emitting a stale `DENY`/`SAMEORIGIN`
 *  that would contradict the CSP the same response just granted. `?embed=1`
 *  drops all frame headers for a proven trusted embedder beyond the
 *  defaults above (see `iframeEmbedAllowed` below) — e.g. an app's own
 *  declared `csp.frameDomains` — the deep-link spelling the builtin
 *  `agentproto_session_chat` widget uses for the `@agentproto/session-chat`
 *  app. guardBrowserOrigin and authorize() still gate the route exactly as
 *  for a top-level tab, and the tool-call route the embedded page POSTs to
 *  keeps its own gating, so embedding widens who can *display* the UI, not
 *  what it can do. */
export async function handleAppUiPage(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  appRegistry: AppRegistry,
  frameAncestors: readonly string[],
  opts?: { detailed?: boolean; framed?: FramedSetting },
): Promise<void> {
  const publicView = !opts?.detailed
  const app = appRegistry.getApp(appId)
  // A built page loads `./assets/...`, which a browser resolves against the
  // document's directory: without the closing slash that is `/apps/<id>/assets/`
  // (a 404, so a blank page). A browser tab that navigates to the bare address is
  // sent to `ui/`, a relative target so any prefix in front of `/apps` is kept.
  // Fetches and other clients keep getting the page itself.
  const [pagePath = "", pageQuery] = (req.url ?? "").split("?")
  const dest = req.headers["sec-fetch-dest"]
  if (
    app?.ui &&
    !pagePath.endsWith("/") &&
    parseAppUiPagePath(pagePath)?.subpath.length === 0 &&
    dest === "document"
  ) {
    res.writeHead(308, { location: `ui/${pageQuery === undefined ? "" : `?${pageQuery}`}`, "cache-control": "no-cache" })
    res.end()
    return
  }
  // `?sessionId=` — only consulted by the live-session builtin
  // (`resolveBuiltinPanelUi`'s doc): the review panel's reviewer-session
  // link deep-links here (`liveSessionUrl`, apps/src/review-panel/ui/
  // render.ts) so the widget boots already pinned instead of self-
  // discovering the newest running session. Handed through RAW —
  // `resolveBuiltinPanelUi` (`isValidDeepLinkSessionId`) is the one that
  // validates it; every other builtin's `resolveBuiltinPanelUi` branch
  // ignores this param entirely.
  const sessionIdParam = new URL(req.url ?? "/", "http://localhost").searchParams.get("sessionId") ?? undefined
  const builtin = app?.ui ? undefined : resolveBuiltinPanelUi(appId, requestHttpBaseUrl(req), sessionIdParam)
  if (!app?.ui && !builtin) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: `app "${appId}" is not installed or has no UI.` }))
    return
  }
  // An app on its own origin (`apps.isolated`) keeps that mode there.
  const framedMode = app?.ui && !edgeVetted(req) ? framedModeOf(opts?.framed, appRegistry, appId) : "off"
  if (framedMode === "invalid") return refuseInvalidFramed(res, opts?.framed)
  // A removed app dir (the install record is stale — see `dirMissing` on
  // `app_list`/`app_status`) is checked before ever touching `ui.path`, both
  // because `stat`ing a path under a gone directory is a redundant ENOENT
  // and because the message this way names the ACTUAL problem (the dir),
  // not the file inside it.
  if (app && !existsSync(app.dir)) {
    const html = renderAppUiErrorHtml({
      appName: app.name ?? appId,
      message: `The app's directory "${app.dir}" no longer exists.`,
      detailPath: app.dir,
      fix: "Reinstall with `app_install <dir>`, or remove the stale install.",
      publicView,
    })
    res.writeHead(500, { "content-type": "text/html; charset=utf-8" })
    res.end(html)
    return
  }
  // Build the bundle first when it's missing or stale and the app declares
  // `ui.build` — single-flight per `uiPath`, so N concurrent first requests
  // join the SAME build. Never blocks this request on the full build though
  // (resolveAppUiBuildState only waits a short fast-path window): a build
  // still running gets a self-refreshing "building" page instead of a
  // request that hangs for the build's whole duration. An app with no
  // `ui.build` (or a build that fails) gets a readable HTML error page
  // naming the path/command, never raw JSON in a page body.
  if (app?.ui) {
    const state = await resolveAppUiBuildState({ dir: app.dir, uiPath: app.ui.path, build: app.ui.build })
    if (state.kind === "building") {
      const html = renderAppUiBuildingHtml({
        appName: app.name ?? appId,
        startedAt: state.startedAt,
        logTail: state.logTail,
        publicView,
      })
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      res.end(html)
      return
    }
    if (state.kind === "error") {
      const html = renderAppUiErrorHtml({
        appName: app.name ?? appId,
        message: state.message,
        detailPath: state.logPath,
        logTail: state.logTail,
        publicView,
      })
      res.writeHead(500, { "content-type": "text/html; charset=utf-8" })
      res.end(html)
      return
    }
  }
  const baseUrl = requestHttpBaseUrl(req)
  // `?embed=1` — the trusted-embedder opt-out (see doc above + the
  // `iframeEmbedAllowed` contract): the flag alone is attacker-controlled,
  // so the header flip additionally requires proof of a trusted embedder.
  const embedRequested =
    new URL(req.url ?? "/", "http://localhost").searchParams.get("embed") === "1"
  const embedGranted = embedRequested && iframeEmbedAllowed(req, app ?? {})
  // The served bytes are the file PLUS the injected bridge and base URL, so
  // the cache key folds in the base URL and the etag hashes the final body.
  // The frame-header decision rides in the etag's variant suffix: a 304 only
  // revalidates a stored copy whose frame headers were decided the same way.
  const variant = embedGranted ? "embed" : undefined
  const reqPath = (req.url ?? "").split("?")[0] ?? ""
  const bridgeTarget = appUiBridgeTarget(reqPath)
  let rep: EncodedRepresentation
  try {
    if (app?.ui && framedMode === "framed") {
      // The single-file build made for sandboxed hosts, when the app ships one: a framed screen loads no sibling file.
      const sibling = mcpUiSibling(app.ui.path)
      const source = sibling !== app.ui.path && existsSync(sibling) ? sibling : app.ui.path
      const st = await stat(source)
      const appBase = appBasePath(reqPath)
      const base = appBase ? publicInstallBase(req, appBase) : undefined
      const { icons, served } = base ? await servedInstallIcons(app) : { icons: [], served: [] }
      const daemonHosts = [req.headers.host ?? "", new URL(baseUrl).host]
      const title = app.ui.title ?? app.name ?? app.appId
      rep = await appUiRepresentations.get(
        `framed\0${source}\0${baseUrl}\0${daemonHosts.join()}\0${variant ?? ""}\0${base ?? ""}\0${bridgeTarget ?? ""}\0${title}\0${JSON.stringify([app.ui.csp, app.ui.install])}\0${JSON.stringify(icons)}\0${served.join()}`,
        `${st.mtimeMs}:${st.size}`,
        async () => {
          const frameDocument = buildFramedDocument(await readFile(source, "utf8"), { csp: app.ui!.csp, daemonHosts })
          const headTags = base ? installHeadTags("", app, base, appleIconIndex(icons, served)) : ""
          const body = Buffer.from(buildFramedShell({ title, headTags, frameDocument, toolTarget: bridgeTarget ?? "./tool-call" }), "utf8")
          return createEncodedRepresentation(body, { compressible: true, etag: strongEtag(body, variant) })
        },
      )
    } else if (app?.ui) {
      const uiPath = app.ui.path
      // Never on an app's own host (`edge.ts`): an operator session is not offered there, whatever the app's setting.
      const operatorEnabled = appOperatorEnabled(app.appId) && !edgeVetted(req)
      const st = await stat(uiPath)
      // Installable UI: tags depend on the request's path prefix and on the
      // app's icon list, so they ride in the cache key.
      const appBase = appBasePath(reqPath)
      const base = appBase ? publicInstallBase(req, appBase) : undefined
      const { icons, served } = base ? await servedInstallIcons(app) : { icons: [], served: [] }
      rep = await appUiRepresentations.get(
        `page\0${uiPath}\0${baseUrl}\0${variant ?? ""}\0${base ?? ""}\0${bridgeTarget ?? ""}\0${operatorEnabled}\0${JSON.stringify(app.ui.install ?? null)}\0${JSON.stringify(icons)}\0${served.join()}`,
        `${st.mtimeMs}:${st.size}`,
        async () => {
          const raw = await readFile(uiPath, "utf8")
          const tags = base ? installHeadTags(raw, app, base, appleIconIndex(icons, served)) : ""
          return appUiPageRepresentation(injectIntoHead(raw, tags), baseUrl, variant, bridgeTarget, operatorEnabled)
        },
      )
    } else {
      const html = builtin!.html
      // `sessionIdParam` folds into the key (not just the `stamp`, which
      // already self-corrects on a mismatch) so concurrent requests for
      // different pinned sessions land in distinct LRU slots instead of
      // repeatedly evicting one shared "builtin\0live_session\0..." entry.
      rep = await appUiRepresentations.get(
        `builtin\0${appId}\0${baseUrl}\0${variant ?? ""}\0${sessionIdParam ?? ""}\0${bridgeTarget ?? ""}`,
        html,
        () =>
          appUiPageRepresentation(html, baseUrl, variant, bridgeTarget),
      )
    }
  } catch (err) {
    const html = renderAppUiErrorHtml({
      appName: app?.name ?? appId,
      message: `Could not read this app's ui html at "${app?.ui?.path}".`,
      detailPath: app?.ui?.path,
      logTail: err instanceof Error ? err.message : String(err),
      publicView,
    })
    res.writeHead(500, { "content-type": "text/html; charset=utf-8" })
    res.end(html)
    return
  }
  // `no-cache` + the strong etag: every open revalidates, an unchanged
  // shell answers 304 instead of re-sending the whole document.
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-cache",
  }
  // No builtin covered here declares `csp.frameDomains` (only the
  // session-chat widget does, and it's excluded from `resolveBuiltinPanelUi`
  // — see that function's doc), so `app ?? {}` degrades a builtin to
  // "embeddable only from the daemon's own origin / a proven vscode-webview",
  // same as an installed app with no `csp.frameDomains` declared. MCP-Apps
  // widget contexts (Claude Desktop's sandboxed opaque iframe, …) can pass
  // NO origin check — the per-boot embed token (`?et=`, iframeEmbedAllowed)
  // is their proof, and a refusal now says which gate fired.
  if (!embedGranted) {
    headers["content-security-policy"] = `frame-ancestors 'self' ${frameAncestors.join(" ")}`.trimEnd()
    if (frameAncestors.length === 0) {
      headers["x-frame-options"] = "SAMEORIGIN"
    }
    // A valid token with a non-iframe sec-fetch-dest is the session-chat
    // widget's blob pass-through FETCHING the html to re-mount it as a
    // blob: document (panel.ts mountBlob) — frame headers are moot for a
    // fetched body, so that isn't a refusal worth logging.
    if (embedRequested && !isValidAppEmbedToken(requestEmbedToken(req))) {
      // Observability: a widget embed that still gets refused names the
      // blocking gate right where the operator can see it — missing
      // Origin/Referer (opaque widget context with no/stale token), or a
      // sec-fetch-dest that isn't an iframe at all.
      console.warn(
        `[app-ui] embed refused for "${appId}": ` +
          JSON.stringify({
            secFetchDest: req.headers["sec-fetch-dest"] ?? null,
            origin: req.headers.origin ?? null,
            referer: req.headers.referer ?? null,
            embedToken: requestEmbedToken(req) != null,
          }),
      )
    }
  }
  // The approval page is handed to whoever holds a chat's address, so it carries its own posture — and only it: every other app page
  // keeps the shared headers above untouched. Nothing of it is kept (a shared or proxied cache would serve one chat's page to the
  // next), and it names no referrer (an address with `?approval=` and a card's value stays out of any outbound request).
  if (appId === APPROVAL_PAGE_APP_ID) {
    headers["cache-control"] = "no-store"
    headers["referrer-policy"] = "no-referrer"
    // One frame, and one only: Telegram Web mounts a Mini App in an iframe of its own origin, so that origin is allowed and no
    // other — not the wider `daemon.frameAncestors` list this daemon may have, and not a second Telegram client. A page whose whole
    // content is one person's request is not offered to a frame someone else can put under a click.
    headers["content-security-policy"] = "frame-ancestors https://web.telegram.org"
    delete headers["x-frame-options"]
  }
  if (framedMode === "framed") {
    const ancestors = headers["content-security-policy"]
    headers["content-security-policy"] = ancestors ? `${ancestors}; ${FRAMED_SHELL_CSP}` : FRAMED_SHELL_CSP
    headers["referrer-policy"] = "no-referrer"
  }
  sendRepresentation(req, res, rep, headers)
}

function refuseInvalidFramed(res: ServerResponse, framed: FramedSetting | undefined): void {
  res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify({ error: "apps_framed_invalid", message: framed?.state === "invalid" ? framed.reason : "" }))
}

/** `GET /store`'s redirect target: `/apps/@agentproto/store/ui` (the @ kept
 *  literal, the `/`s kept — the standalone route's `(.+)` appId group accepts
 *  either the literal-slash or the %2F-encoded spelling, and the literal one
 *  is what a browser's location bar shows for appStandaloneUrl links),
 *  preserving this request's query string verbatim. */
export function normalizeStoreRedirectUrl(rawUrl: string, appId: string = STORE_PANEL_APP_ID): string {
  const queryIndex = rawUrl.indexOf("?")
  const query = queryIndex >= 0 ? rawUrl.slice(queryIndex) : ""
  const [scope, name] = appId.split("/")
  return `/apps/${scope}/${name}/ui${query}`
}

/** The first-party App Store app (published in the apps catalog). Re-exported
 *  for the HTTP layer's existing callers; owned by builtin-apps.ts so the
 *  catalog fallback and the `/store` redirect can't drift. */
export { INSTALLED_STORE_APP_ID }

/** `GET /store` target: the installed `@agentproto/app-store` app when it can
 *  serve a page (record has a `ui`, its dir exists, and its `ui.path` bundle
 *  exists or a `ui.build` can produce it), else the builtin panel. A record
 *  whose bundle is gone with no way to rebuild it would only reach
 *  `handleAppUiPage`'s error page, so the builtin panel serves instead.
 *  The builtin stays the fallback so `/store` works on a fresh daemon, but an
 *  installed storefront wins: otherwise a machine has two App Stores, the
 *  builtin's plain list being the one the short url and the CLI opened. */
export function resolveStoreRedirectUrl(
  rawUrl: string,
  registry: Pick<AppRegistry, "getApp"> | undefined,
): string {
  const installed = registry?.getApp(INSTALLED_STORE_APP_ID)
  if (installed?.ui && existsSync(installed.dir)) {
    const bundle = isAbsolute(installed.ui.path) ? installed.ui.path : join(installed.dir, installed.ui.path)
    if (existsSync(bundle) || installed.ui.build !== undefined) {
      return normalizeStoreRedirectUrl(rawUrl, INSTALLED_STORE_APP_ID)
    }
  }
  return normalizeStoreRedirectUrl(rawUrl)
}
/** `GET /apps/:appId/ui/assets/:file` — `:file` is captured raw and
 *  validated by `isValidAppUiAssetName` (a bad name is a 404, never a path). */
export const APP_UI_ASSET_RE = /^\/apps\/(.+?)\/ui\/assets\/([^/]*)$/

/** `GET /apps/:appId/manifest.webmanifest` and `GET /apps/:appId/icons/:n` —
 *  the installable-UI routes (app-ui-install.ts). */
export const APP_MANIFEST_RE = /^\/apps\/(.+?)\/manifest\.webmanifest$/
export const APP_ICON_RE = /^\/apps\/(.+?)\/icons\/(\d{1,2})$/

export async function handleAppManifest(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  appRegistry: AppRegistry,
  base: string,
): Promise<void> {
  const app = appRegistry.getApp(appId)
  if (!app?.ui) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
    return
  }
  const manifest = await buildAppManifest(app, base, publicInstallBase(req, base))
  res.writeHead(200, {
    "content-type": "application/manifest+json; charset=utf-8",
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
  })
  res.end(JSON.stringify(manifest))
}

export async function handleAppIcon(
  res: ServerResponse,
  appId: string,
  index: number,
  appRegistry: AppRegistry,
): Promise<void> {
  const app = appRegistry.getApp(appId)
  const icon = app?.ui ? await readInstallIcon(app, index) : undefined
  if (!icon) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
    return
  }
  res.writeHead(200, {
    "content-type": icon.type,
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    // An svg is an image here, never a document: no script can run from it.
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  })
  res.end(icon.bytes)
}

/** The app-UI static shell: the page, and its assets with a valid flat file
 *  name. The ONE predicate the tunnel-auth exemption consults
 *  (`tunnelBearerAllowed`) — everything under it (tool-call, external-blob,
 *  a malformed asset path) stays gated. */
export function isAppUiShellRequest(method: string, path: string): boolean {
  if (method !== "GET") return false
  if (parseAppUiPagePath(path) !== undefined) return true
  if (APP_MANIFEST_RE.test(path) || APP_ICON_RE.test(path)) return true
  const asset = path.match(APP_UI_ASSET_RE)
  return asset !== null && isValidAppUiAssetName(asset[2]!)
}

/** Encoded page representations and asset bodies, keyed per path (+ base
 *  URL for pages) and stamped by mtime + size — see app-ui-delivery.ts. */
const appUiRepresentations = createRepresentationCache(64)

function appUiPageRepresentation(
  raw: string,
  baseUrl: string,
  variant: string | undefined,
  bridgeTarget?: string,
  operatorEnabled?: boolean,
): EncodedRepresentation {
  const html = injectStandaloneAppBridge(raw, baseUrl, { toolTarget: bridgeTarget, operatorEnabled })
  const body = Buffer.from(html, "utf8")
  return createEncodedRepresentation(body, { compressible: true, etag: strongEtag(body, variant) })
}

/** `GET /apps/:appId/ui/assets/:file` — a flat file from the directory
 *  holding the app's `ui.path` html (`<app>/.agentproto/ui/assets/` for the
 *  conventional layout), for a split Vite build's hashed chunks. Gated
 *  exactly like the page (same guard, same tunnel exemption). `:file` must
 *  pass `isValidAppUiAssetName` and the resolved real path must stay inside
 *  the assets dir (symlink escape); anything else is a 404. Builtin panels
 *  ship single-file html, so they have no assets. */
export async function handleAppUiAsset(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  file: string,
  appRegistry: AppRegistry,
  framed?: FramedSetting,
): Promise<void> {
  const notFound = (): void => {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
  }
  const app = appRegistry.getApp(appId)
  if (!app?.ui || !isValidAppUiAssetName(file)) return notFound()
  // A framed screen is one file: none of the app's files is served next to its shell.
  const framedMode = edgeVetted(req) ? "off" : framedModeOf(framed, appRegistry, appId)
  if (framedMode === "invalid") return refuseInvalidFramed(res, framed)
  if (framedMode === "framed") {
    if (req.headers["service-worker"] !== "script") return notFound()
    const rawPath = (req.url ?? "").split("?")[0] ?? ""
    res.writeHead(200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-store",
      "service-worker-allowed": rawPath.slice(0, -`/assets/${file}`.length),
    })
    res.end(FRAMED_RETIRE_WORKER)
    return
  }
  const assetsDir = join(dirname(app.ui.path), "assets")
  let target: string
  let st: Awaited<ReturnType<typeof stat>>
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
  const rep = await appUiRepresentations.get(`asset\0${target}`, `${st.mtimeMs}:${st.size}`, async () =>
    createEncodedRepresentation(await readFile(target), {
      compressible: isCompressibleContentType(contentType),
    }),
  )
  // A service worker (`sw.js`) and a web-app manifest are NOT hashed
  // build outputs: they must revalidate, and the worker must be allowed to
  // control the page one level up (`/apps/:appId/ui`), which browsers only
  // permit when the script's response says so.
  const isServiceWorker = file === "sw.js"
  const isManifest = file.endsWith(".webmanifest")
  const rawPath = (req.url ?? "").split("?")[0] ?? ""
  const pageScope = rawPath.endsWith(`/assets/${file}`)
    ? rawPath.slice(0, -`/assets/${file}`.length)
    : undefined
  sendRepresentation(req, res, rep, {
    "content-type": contentType,
    "cache-control": isServiceWorker || isManifest ? "no-cache" : IMMUTABLE_CACHE_CONTROL,
    ...(isServiceWorker && pageScope ? { "service-worker-allowed": pageScope } : {}),
  })
}

/** Trusted-embedder proof for the `?embed=1` header flip on
 *  `GET /apps/:appId/ui`. The query flag is attacker-controlled, so a bare
 *  `?embed=1` never relaxes `frame-ancestors 'none'` — the request must
 *  additionally look like an iframe navigation from an origin a hostile
 *  web page cannot hold:
 *
 *  1. `sec-fetch-dest: iframe` — present and not `iframe` (a top-level
 *     `document` navigation is not an embed; it never needs the flip) ⇒
 *     refuse. Absent header (non-Fetch-Metadata user agents) is tolerated,
 *     but then the Origin/Referer check below is mandatory.
 *  2. Origin/Referer must be present and resolve to an allowlisted
 *     embedding origin (see `iframeEmbedOriginAllowed`). ABSENCE of both
 *     Origin and Referer (no-referrer meta, sandboxed frame) ⇒ refuse; a
 *     cross-origin hostile origin ⇒ refuse.
 *
 *  Purely about who may receive a frame-able response: guardBrowserOrigin
 *  and authorize() keep gating the route exactly as before. */
export function iframeEmbedAllowed(
  req: IncomingMessage,
  app: { ui?: { csp?: { frameDomains?: readonly string[] } } },
): boolean {
  const secFetchDest = req.headers["sec-fetch-dest"]
  if (secFetchDest !== undefined && secFetchDest !== "iframe") return false

  // MCP-Apps widget contexts (Claude Desktop's sandboxed opaque iframe, …)
  // can pass NO origin check — the per-boot embed token (embed-tokens.ts),
  // baked into the panel's own resource and appended to the frame URL by the
  // panel bridge, is the third proof alongside the origin checks below.
  if (isValidAppEmbedToken(requestEmbedToken(req))) return true

  const origin = typeof req.headers.origin === "string" && req.headers.origin.length > 0 ? req.headers.origin : null
  const referer = typeof req.headers.referer === "string" && req.headers.referer.length > 0 ? req.headers.referer : null
  if (!origin && !referer) return false

  const candidates = new Set<string>()
  if (origin) candidates.add(origin)
  if (referer) {
    try {
      candidates.add(new URL(referer).origin)
    } catch {
      // Unparseable Referer contributes nothing; Origin alone may still allow.
    }
  }

  const host = req.headers.host
  const daemonOrigins = host ? [`http://${host}`, `https://${host}`] : []
  for (const candidate of candidates) {
    if (candidate.startsWith("vscode-webview://")) return true
    if (daemonOrigins.includes(candidate)) return true
    if ((app.ui?.csp?.frameDomains ?? []).includes(candidate)) return true
  }
  return false
}

/** The `et` embed token carried by a request url, or null. */
export function requestEmbedToken(req: IncomingMessage): string | null {
  try {
    return new URL(req.url ?? "/", "http://localhost").searchParams.get("et")
  } catch {
    return null
  }
}

/** The scoped guardBrowserOrigin pass-through for the app UI page and its
 *  `/ui/assets/*` files: a trusted embedder (`iframeEmbedOriginAllowed`), or the
 *  pair page's own origin as the daemon signed it onto the request on the
 *  pairing path. A browser sends `Origin` on a module script, so without the
 *  second case every JS chunk of a split UI was a 403 over a pairing. The signed
 *  header is set by the daemon over what the caller sent and carries an HMAC a
 *  web page cannot produce. */
export function appUiOriginTrusted(
  req: IncomingMessage,
  app: { ui?: { csp?: { frameDomains?: readonly string[] } } },
): boolean {
  return originIsSignedPublicBase(req.headers, req.headers.origin) || iframeEmbedOriginAllowed(req, app)
}

/** The origin half of `iframeEmbedAllowed`, WITHOUT the `sec-fetch-dest`
 *  / embed-flag requirements — the scoped guardBrowserOrigin pass-through
 *  for the /ui route. A browser drive-by can never present these origins:
 *  a web page's Origin is always http(s) (a hostile page cannot hold
 *  `vscode-webview://<random-id>`), and a `csp.frameDomains` entry is
 *  explicitly declared as a trusted framer by the app's own bundle. The
 *  daemon's own origin needs no bypass — it already matches the localhost
 *  defaults. Everything else keeps taking the guard's 403. */
export function iframeEmbedOriginAllowed(
  req: IncomingMessage,
  app: { ui?: { csp?: { frameDomains?: readonly string[] } } },
): boolean {
  const origin = typeof req.headers.origin === "string" && req.headers.origin.length > 0 ? req.headers.origin : null
  const referer = typeof req.headers.referer === "string" && req.headers.referer.length > 0 ? req.headers.referer : null
  if (!origin && !referer) return false
  const candidates = new Set<string>()
  if (origin) candidates.add(origin)
  if (referer) {
    try {
      candidates.add(new URL(referer).origin)
    } catch {
      // Unparseable Referer contributes nothing.
    }
  }
  for (const candidate of candidates) {
    if (candidate.startsWith("vscode-webview://")) return true
    if ((app.ui?.csp?.frameDomains ?? []).includes(candidate)) return true
  }
  return false
}

/** Map a file extension to the `OutboundAttachment["type"]` bucket
 *  `mimeTypeFor` (outbound-adapters.ts) expects, so `/external-blob` can
 *  reuse that lookup instead of hand-rolling a second MIME table. Any
 *  extension not recognized here still resolves through `mimeTypeFor`'s
 *  "document" branch, which falls back to `application/octet-stream`. */
function outboundKindForExt(ext: string): "photo" | "document" | "video" | "audio" {
  const e = ext.toLowerCase()
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(e)) return "photo"
  if ([".mp4", ".mov", ".webm"].includes(e)) return "video"
  if ([".mp3", ".ogg", ".wav", ".m4a"].includes(e)) return "audio"
  return "document"
}

/** Types a browser may show in place. Anything else is sent as a download. */
const INLINE_BLOB_TYPE_RE = /^(image\/(png|jpeg|gif|webp)|video\/|audio\/|application\/(pdf|json)$|text\/(plain|csv)$)/

/** Headers of an `external-blob` file. The type is never sniffed, and the response is sandboxed with no script. PDF is the exception:
 *  browsers do not run their PDF viewer in a sandboxed response. */
function externalBlobHeaders(contentType: string, fileName: string): Record<string, string> {
  const encodedName = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return {
    "content-type": contentType,
    "content-disposition": INLINE_BLOB_TYPE_RE.test(contentType) ? "inline" : `attachment; filename*=UTF-8''${encodedName}`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...(contentType === "application/pdf"
      ? {}
      : { "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox" }),
  }
}

/** `GET /apps/:appId/external-blob?root=<exact-granted-root>&path=<relative>`
 *  — streams a file's raw bytes from one of an installed app's granted
 *  `InstalledApp.externalReadRoots`, the binary-content sibling of the
 *  `app_external_read` MCP tool (app-external.ts), which only serves an
 *  allowlist of text-ish extensions into a tool's JSON response. `root`
 *  must be an exact string match to a granted entry (same boundary as the
 *  MCP tools — no prefix/fuzzy match); `path` is resolved against it with
 *  `resolveExternalPath` + a symlink-escape recheck, the exact same guard
 *  `app_external_list`/`app_external_read` use, not a re-derived one. GET
 *  only, read-only: this route never writes/deletes, and there is no size
 *  cap — PDFs/images are meant to flow through here unlike the text tool.
 *  The bytes are data, never a page of the daemon: see `externalBlobHeaders`. */
export async function handleAppExternalBlob(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  appRegistry: AppRegistry,
  framed?: FramedSetting,
): Promise<void> {
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const app = appRegistry.getApp(appId)
  if (!app) {
    reply(404, { error: `app "${appId}" is not installed.` })
    return
  }
  // A framed screen reads no file through this route (its bridge has no such method).
  const framedMode = edgeVetted(req) ? "off" : framedModeOf(framed, appRegistry, app.appId)
  if (framedMode === "invalid") return refuseInvalidFramed(res, framed)
  if (framedMode === "framed") {
    reply(403, { error: "apps_framed", message: `app "${app.appId}" is framed (\`apps.framed\`): its files are not served over this route.` })
    return
  }
  const reqUrl = req.url ?? ""
  const qs = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
  const root = qs.get("root")
  const relPath = qs.get("path") ?? ""
  if (!root) {
    reply(400, { error: "missing_root" })
    return
  }
  if (!isExternalRootGranted(app, root)) {
    reply(403, { error: `root "${root}" is not granted to app "${appId}".` })
    return
  }
  const safeRoot = await realpathExternalRoot(root)
  if (!safeRoot) {
    reply(404, { error: `root "${root}" is not accessible.` })
    return
  }
  let target: string
  try {
    target = resolveExternalPath(safeRoot, relPath)
    await assertExternalPathRealInside(safeRoot, target)
  } catch (err) {
    reply(400, { error: err instanceof Error ? err.message : String(err) })
    return
  }
  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await stat(target)
  } catch {
    reply(404, { error: `"${relPath}" not found under root "${root}".` })
    return
  }
  if (st.isDirectory()) {
    reply(400, { error: `"${relPath}" is a directory, not a file.` })
    return
  }
  const ext = extname(target)
  res.writeHead(200, externalBlobHeaders(mimeTypeFor(ext, outboundKindForExt(ext)), basename(target)))
  const stream = createReadStream(target)
  stream.on("error", () => res.destroy())
  stream.pipe(res)
}

/** True when a page loads its own shell: the browser reports the same origin
 *  (`Sec-Fetch-Site: same-origin`, which a page script cannot set — the `Sec-`
 *  prefix is forbidden to it) AND the request was reached at the origin its
 *  `Origin` names. Both are required: `X-Forwarded-Host` is NOT a forbidden
 *  header, so a page that named its own origin in it would pass on that alone. */
export function appUiShellSameOrigin(req: IncomingMessage): boolean {
  return req.headers["sec-fetch-site"] === "same-origin" && isSameOriginRequest(req)
}

/** The origin guard plus its refusal log. `guardBrowserOrigin` writes the 403
 *  and says nothing, so a shell that cannot load its own files left no trace
 *  anywhere. Route and Origin only: the page keeps its link token in the URL
 *  fragment, which never reaches the server, and the query string may carry an
 *  embed token, so neither is logged. */
export function guardAppUiShell(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  guard: (req: IncomingMessage, res: ServerResponse) => boolean,
): boolean {
  if (!guard(req, res)) return false
  console.warn(
    "[app-ui] shell refused: " +
      JSON.stringify({
        app: appId,
        route: (req.url ?? "").split("?")[0] ?? "/",
        origin: req.headers.origin ?? null,
        secFetchDest: req.headers["sec-fetch-dest"] ?? null,
        secFetchSite: req.headers["sec-fetch-site"] ?? null,
      }),
  )
  return true
}
