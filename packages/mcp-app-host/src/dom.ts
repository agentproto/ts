/**
 * Browser DOM adapter for {@link createMcpAppHost}: mounts an MCP App's
 * `ui://` html in an iframe and speaks the protocol to it over ext-apps'
 * message protocol.
 *
 * Two isolation modes:
 *
 * - **Sandbox origin** (MCP Apps spec, "Rendering the MCP App"): the view is
 *   served as a document by a server the host controls, on an origin that
 *   differs from the host's, with its CSP as an HTTP header, and the iframe
 *   carries `allow-scripts allow-same-origin`. The origin boundary — not an
 *   opaque origin — is what keeps the view away from the host's DOM, storage
 *   and cookies. Resolved by a {@link McpAppSandboxResolver} (by default the
 *   embedding daemon's `POST /mcp-app-sandbox/views`).
 * - **Restricted** (fallback when no sandbox origin is available): an
 *   opaque-origin `srcdoc` iframe (`sandbox` without `allow-same-origin`)
 *   with the CSP as a `<meta>`. Keeps the view away from the host's DOM,
 *   storage and cookies, but is NOT an egress/isolation boundary against a
 *   hostile view (see {@link EpochTransport}); views that need a real origin
 *   (IndexedDB, emulators, OAuth callbacks) cannot run. Opt-in only
 *   (`allowRestricted`); logged as "restricted mode".
 *
 * `buildCspPolicy` / `buildCspMeta` / `injectCsp` are pure string functions,
 * usable (and tested) without a DOM.
 */

import {
  buildAllowAttribute,
  type McpUiResourcePermissions,
  PostMessageTransport,
} from "@modelcontextprotocol/ext-apps/app-bridge"
import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js"
import { type JSONRPCMessage, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js"

import { createMcpAppHost, type McpAppHost, type McpAppHostOptions } from "./host.js"
import { buildCspPolicy } from "./csp.js"
import type { McpAppUi, McpAppUiCsp } from "./types.js"

export { buildCspPolicy }
export type { McpAppUi, McpAppUiCsp }

/** Restricted mode: never `allow-same-origin`. With it, a srcdoc iframe
 *  shares the host's origin and its scripts could reach straight into the
 *  embedding page. No popups either: a window opened by the view is outside
 *  the iframe's CSP (`connect-src 'none'`), so it would be a way out for data;
 *  links go through the host's `openLink` handler instead. */
export const MCP_APP_SANDBOX = "allow-scripts allow-forms"

/** Sandbox-origin mode: `allow-same-origin` is REQUIRED by the spec and safe
 *  only because the document lives on an origin different from the host's. */
export const MCP_APP_SANDBOX_ORIGIN =
  "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"

/** Where a view document was registered for serving. */
export interface McpAppSandboxView {
  /** Absolute URL of the view document. */
  url: string
  /** Its origin (`scheme://host[:port]`); must differ from the host's. */
  origin: string
  /** The origin is shared with other views: only ONE view per such origin is
   *  mounted at a time (same-origin views can script each other), the others
   *  fall back to restricted mode. */
  shared?: boolean
}

/** Registers a view with the server that owns the sandbox origin. Resolve
 *  `null` when none is available (the view then runs in restricted mode). */
export type McpAppSandboxResolver = (
  ui: Pick<McpAppUi, "html" | "csp" | "permissions">,
) => Promise<McpAppSandboxView | null>

export interface DaemonSandboxResolverOptions {
  /** The daemon's base URL (default: nothing — required). */
  baseUrl: string
  fetch?: typeof fetch
  /** Extra headers (e.g. a bearer) for non-same-origin callers. */
  headers?: Record<string, string>
}

/**
 * Resolver for the daemon's `POST /mcp-app-sandbox/views`. Any failure (older
 * daemon: 404, sandbox disabled: 501, network) resolves `null`.
 */
export function createDaemonSandboxResolver(opts: DaemonSandboxResolverOptions): McpAppSandboxResolver {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis)
  const endpoint = new URL("/mcp-app-sandbox/views", opts.baseUrl).toString()
  const hostOrigin = new URL(opts.baseUrl).origin
  return async (ui) => {
    let res: Response
    try {
      res = await doFetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...opts.headers },
        body: JSON.stringify({ html: ui.html, csp: ui.csp, permissions: ui.permissions }),
      })
    } catch {
      return null
    }
    if (!res.ok) return null
    let body: unknown
    try {
      body = await res.json()
    } catch {
      return null
    }
    const url = (body as { url?: unknown })?.url
    if (typeof url !== "string") return null
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return null
    }
    // Never trust the server blindly with the one property that matters: the
    // view must NOT share the host's origin.
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin === hostOrigin) {
      return null
    }
    const shared = (body as { shared?: unknown }).shared === true
    return { url: parsed.toString(), origin: parsed.origin, ...(shared ? { shared: true } : {}) }
  }
}

function isHttpUrlOnOrigin(view: McpAppSandboxView): boolean {
  try {
    const u = new URL(view.url)
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === view.origin
  } catch {
    return false
  }
}

/** Shared sandbox origins that currently host a mounted view. */
const sharedOriginsInUse = new Set<string>()

/** Per-host-origin memo of "no sandbox origin here", so a daemon without the
 *  route is probed once a minute, not once per mounted view. */
const unavailableUntil = new Map<string, number>()
const UNAVAILABLE_TTL_MS = 60_000

function autoResolver(doc: Document): McpAppSandboxResolver | undefined {
  const loc = doc.defaultView?.location
  if (!loc || (loc.protocol !== "http:" && loc.protocol !== "https:")) return undefined
  const inner = createDaemonSandboxResolver({ baseUrl: loc.origin })
  return async (ui) => {
    if ((unavailableUntil.get(loc.origin) ?? 0) > Date.now()) return null
    const view = await inner(ui)
    if (!view) unavailableUntil.set(loc.origin, Date.now() + UNAVAILABLE_TTL_MS)
    return view
  }
}

/**
 * Transport to a view on a known origin. Unlike ext-apps' PostMessageTransport
 * (which posts to `"*"` and only checks `event.source`), outgoing messages are
 * addressed to the sandbox origin — so a view that navigates its frame
 * elsewhere cannot receive tool results — and incoming ones must come from
 * both the iframe's window AND that origin.
 */
export class OriginPinnedTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  sessionId?: string
  private listener?: (event: MessageEvent) => void

  constructor(
    private readonly view: Window,
    private readonly origin: string,
    private readonly listenOn: Window,
  ) {}

  async start(): Promise<void> {
    if (this.listener) throw new Error("OriginPinnedTransport already started")
    this.listener = (event) => {
      if (event.source !== this.view || event.origin !== this.origin) return
      const parsed = JSONRPCMessageSchema.safeParse(event.data)
      if (!parsed.success) {
        this.onerror?.(new Error("Invalid JSON-RPC message from view"))
        return
      }
      this.onmessage?.(parsed.data)
    }
    this.listenOn.addEventListener("message", this.listener)
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.view.postMessage(message, this.origin)
  }

  async close(): Promise<void> {
    if (this.listener) this.listenOn.removeEventListener("message", this.listener)
    this.listener = undefined
    this.onclose?.()
  }
}

/**
 * Restricted mode (opaque origin) cannot address messages to an origin, and a
 * sandboxed frame that navigates keeps the same opaque origin and the same
 * `WindowProxy`: `event.source` alone cannot tell the original document from
 * a page the view navigated to (which has no CSP from the `srcdoc`). So the
 * transport is tied to one document: every `load` of the iframe past the
 * first one is a navigation, which revokes the transport
 * for good (inbound messages dropped, sends refused, host closed).
 *
 * Known limit: this is detection by `load`, not an identity binding. The first
 * `load` seen is assumed to be the mounted document's, and a navigated
 * document can act before its own `load` fires. A nonce or a port handed to the
 * mounted document would not change that: the view is the party that decides
 * what the page it navigates to knows. So restricted mode narrows the channel
 * (no popups, handshake gate, revocation on a seen navigation) but is not an
 * isolation boundary against a hostile view; the sandbox-origin mode, whose
 * transport is origin-pinned, is.
 */
export class EpochTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  sessionId?: string
  private loads = 0
  private revoked = false
  private readonly onLoad = () => {
    this.loads += 1
    if (this.loads > 1) this.revoke()
  }

  constructor(
    private readonly inner: Transport,
    private readonly frame: Pick<HTMLIFrameElement, "addEventListener" | "removeEventListener">,
  ) {
    inner.onmessage = (message) => {
      if (!this.revoked) this.onmessage?.(message)
    }
    inner.onerror = (error) => this.onerror?.(error)
    inner.onclose = () => this.onclose?.()
  }

  private revoke(): void {
    if (this.revoked) return
    this.revoked = true
    this.frame.removeEventListener("load", this.onLoad)
    void this.inner.close().catch(() => {})
  }

  async start(): Promise<void> {
    this.frame.addEventListener("load", this.onLoad)
    await this.inner.start()
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    if (this.revoked) throw new Error("MCP App view navigated: transport revoked")
    await this.inner.send(message, options)
  }

  async close(): Promise<void> {
    this.frame.removeEventListener("load", this.onLoad)
    this.revoked = true
    await this.inner.close()
  }
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")
}

/** The `<meta http-equiv="Content-Security-Policy">` tag for a view. */
export function buildCspMeta(csp: McpAppUiCsp | undefined): string {
  return `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(buildCspPolicy(csp))}">`
}

/** HTML whitespace is exactly these five characters (NOT `\s`: NBSP and BOM are text). */
const LEADING_DOCTYPE = /^[ \t\n\f\r]*<!doctype[^>]*>/i

/**
 * Inject the CSP meta ahead of ALL author content, interpreting none of it.
 *
 * The only thing skipped is a doctype that opens the document (so the view
 * does not fall into quirks mode); the meta goes in a `<head>` created right
 * there. No comment, tag, attribute or quote in the author's HTML is parsed,
 * so no markup trick (`<!-->`, `--!>`, a quote in an unquoted value,
 * `<noscript>`, NBSP/BOM before `<html>`, an unclosed element…) can move the
 * meta behind author script: the HTML parser opens its implicit `<html>` and
 * `<head>` for our `<head>` and the author's own `<head>` start tag is then
 * ignored. A CSP meta the view ships itself stays in place: browsers enforce
 * every policy present, so it can only tighten ours.
 */
export function injectCsp(html: string, csp: McpAppUiCsp | undefined): string {
  const doctype = LEADING_DOCTYPE.exec(html)
  return insertAt(html, doctype ? doctype[0].length : 0, `<head>${buildCspMeta(csp)}</head>`)
}

function insertAt(html: string, index: number, fragment: string): string {
  return html.slice(0, index) + fragment + html.slice(index)
}

const PERMISSION_KEYS = ["camera", "microphone", "geolocation", "clipboardWrite"] as const

/** Narrow a verbatim `_meta.ui.permissions` record to the spec's
 *  `McpUiResourcePermissions` — each permission is an (empty) object when
 *  requested; anything else is ignored. */
export function toResourcePermissions(
  permissions: Record<string, unknown> | undefined,
): McpUiResourcePermissions {
  const out: McpUiResourcePermissions = {}
  if (!permissions) return out
  for (const key of PERMISSION_KEYS) {
    const value = permissions[key]
    if (typeof value === "object" && value !== null) out[key] = {}
  }
  return out
}

/** Browser features a view may ask for beyond the spec's four (`camera`,
 *  `microphone`, `geolocation`, `clipboardWrite`): a view that talks to a
 *  Bluetooth or HID device, reads a gamepad or goes fullscreen is blocked by the
 *  default Permissions Policy of a sandboxed iframe until the host delegates the
 *  feature. `usb` and `serial` are left out on purpose: nothing asks for them yet. Same rule as the spec's keys: an (empty) object under the name in
 *  `_meta.ui.permissions` asks for it, nothing is delegated otherwise. */
const DEVICE_PERMISSION_KEYS = ["bluetooth", "hid", "gamepad", "fullscreen"] as const

/** The `allow` attribute for a view: the spec's permissions, then the device ones it declared. */
function buildViewAllow(permissions: Record<string, unknown> | undefined): string {
  const parts = [buildAllowAttribute(toResourcePermissions(permissions))].filter(Boolean)
  for (const key of DEVICE_PERMISSION_KEYS) {
    const value = permissions?.[key]
    if (typeof value === "object" && value !== null) parts.push(key)
  }
  return parts.join("; ")
}

export interface MountMcpAppOptions extends McpAppHostOptions {
  container: HTMLElement
  ui: Pick<McpAppUi, "html" | "csp" | "permissions" | "prefersBorder">
  /**
   * How to obtain a dedicated sandbox origin for the view. Omitted ⇒ auto:
   * the embedding page's own daemon (`POST <location.origin>/mcp-app-sandbox/views`)
   * when the page is http(s). `false` ⇒ always restricted mode.
   */
  sandbox?: McpAppSandboxResolver | false
  /**
   * Opt in to restricted mode (opaque-origin `srcdoc`) when no sandbox origin
   * is available. Default `false`: the mount is refused instead, because
   * restricted mode is not an isolation boundary against a hostile view (a
   * view can navigate its own frame, see {@link EpochTransport}). Set it only
   * for views the embedder already trusts.
   */
  allowRestricted?: boolean
}

export interface MountedMcpApp {
  /** `"sandbox-origin"` (spec) or `"restricted"` (opaque-origin fallback). */
  mode: "sandbox-origin" | "restricted"
  iframe: HTMLIFrameElement
  host: McpAppHost
  /** Tear the view down (`ui/resource-teardown`), then remove the iframe.
   *  Idempotent. */
  dispose(): Promise<void>
}

export async function mountMcpApp(opts: MountMcpAppOptions): Promise<MountedMcpApp> {
  const { container, ui, sandbox, allowRestricted, ...hostOptions } = opts
  const doc = container.ownerDocument
  const resolver = sandbox === false ? undefined : (sandbox ?? autoResolver(doc))
  let view: McpAppSandboxView | null = null
  if (resolver) {
    try {
      view = await resolver(ui)
    } catch {
      view = null
    }
  }
  // Enforced here, for EVERY resolver, not just the daemon's: a view on the
  // host's own origin with `allow-same-origin` would have the host page.
  if (view && (view.origin === doc.defaultView?.location.origin || !isHttpUrlOnOrigin(view))) {
    console.warn("[mcp-app-host] refused a sandbox view on the host's own origin (or an invalid URL).")
    view = null
  }
  let claimedSharedOrigin: string | undefined
  if (view?.shared) {
    if (sharedOriginsInUse.has(view.origin)) {
      console.warn("[mcp-app-host] another view already uses this shared sandbox origin; mounting this one restricted.")
      view = null
    } else {
      sharedOriginsInUse.add(view.origin)
      claimedSharedOrigin = view.origin
    }
  }
  if (!view && allowRestricted !== true) {
    throw new Error(
      "mountMcpApp: no dedicated sandbox origin is available and restricted mode is not allowed " +
        "(it is not an isolation boundary against an untrusted view). Provide a sandbox resolver, " +
        "or pass `allowRestricted: true` for a view you trust.",
    )
  }
  if (!view) {
    console.warn(
      "[mcp-app-host] view in restricted mode: no dedicated sandbox origin available " +
        "(opaque-origin srcdoc; views that need IndexedDB, a real origin or OAuth callbacks may not run).",
    )
  }

  const iframe = doc.createElement("iframe")
  iframe.setAttribute("sandbox", view ? MCP_APP_SANDBOX_ORIGIN : MCP_APP_SANDBOX)
  // The view's URL is a capability: never let it ride in a Referer.
  iframe.referrerPolicy = "no-referrer"
  const allow = buildViewAllow(ui.permissions)
  if (allow) iframe.setAttribute("allow", allow)
  iframe.style.display = "block"
  iframe.style.width = "100%"
  iframe.style.border = ui.prefersBorder ? "1px solid rgba(127, 127, 127, 0.35)" : "0"
  if (view) iframe.src = view.url
  else iframe.srcdoc = injectCsp(ui.html, ui.csp)
  container.appendChild(iframe)

  const viewWindow = iframe.contentWindow
  const hostWindow = doc.defaultView
  if (!viewWindow || !hostWindow) {
    if (claimedSharedOrigin) sharedOriginsInUse.delete(claimedSharedOrigin)
    iframe.remove()
    throw new Error("mountMcpApp: container is not attached to a document with a browsing context")
  }
  // Pinned both ways: we only post to this iframe, and only accept messages
  // from this iframe's window (and, in sandbox-origin mode, its origin).
  const transport = view
    ? new OriginPinnedTransport(viewWindow, view.origin, hostWindow)
    : new EpochTransport(new PostMessageTransport(viewWindow, viewWindow), iframe)
  let host: McpAppHost
  try {
    host = await createMcpAppHost(transport, hostOptions)
  } catch (err) {
    if (claimedSharedOrigin) sharedOriginsInUse.delete(claimedSharedOrigin)
    iframe.remove()
    throw err
  }

  let disposed: Promise<void> | undefined
  return {
    mode: view ? "sandbox-origin" : "restricted",
    iframe,
    host,
    dispose() {
      disposed ??= host.teardown().finally(() => {
        if (claimedSharedOrigin) sharedOriginsInUse.delete(claimedSharedOrigin)
        iframe.remove()
      })
      return disposed
    },
  }
}
