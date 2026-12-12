/**
 * The ONE rule for handing a person a link to an installed app's UI.
 *
 * A paired device already has a permanent route back to the daemon — the
 * pairing page proxies `/d/<routeId>/apps/<appId>/ui/…` through the E2E
 * rendezvous tunnel, so that URL keeps working across restarts and never
 * expires. An ephemeral tunnel (`*.trycloudflare.com`, or a private guard link
 * with a short TTL) is only a FALLBACK, for when no device is paired at all.
 *
 * Both link producers in the product — the daemon's `app_link_mint` tool and
 * an app's share controller — must call {@link resolveAppShareLink} instead of
 * each deciding for itself, so a person always gets the same link for the same
 * situation. This module is pure (no I/O), so the rule is unit-testable and can
 * be embedded by any host.
 *
 * It also parses the generic `[[app: Label | appId | path]]` marker used by
 * chat surfaces (a message body, `notify_user`, …) into the buttons a chat
 * adapter renders (Telegram `web_app` / inline URL buttons). See
 * {@link parseAppMarkers}.
 */

/** A segment the UI route accepts: an app id (`@scope/name` or `name`) or a
 *  path under the app's UI. Rejects anything that could escape the route. */
const APP_ID_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

/** Host-wired defaults for the permanent device route. */
export interface AppShareDefaults {
  /** The daemon's public origin, e.g. `https://<fqdn>`. */
  sharePublicBase?: string | undefined
  /** The pairing route id (`/d/<routeId>/…`) when a device is paired. */
  shareRouteId?: string | undefined
}

/** Result of the single link rule. */
export type AppShareLink =
  | { kind: "device"; url: string }
  | { kind: "tunnel"; url: string }
  | { kind: "none"; reason: string }

export interface ResolveAppShareLinkInput {
  /** Installed app id, e.g. `@agentproto/session-chat`. */
  appId: string
  /**
   * The permanent route id under `/d/<routeId>/…` — the pairing id a device
   * knows this daemon by (its daemon fingerprint on a daemon origin). Present
   * only when at least one device is paired AND a public base is known.
   */
  routeId?: string | undefined
  /** The daemon's public origin (`https://<fqdn>`), no path. */
  publicBase?: string | undefined
  /** A path under the app's UI, e.g. `ui/i/default/pad?x=y`. Optional. */
  path?: string | undefined
  /**
   * Fallback link when no device is paired: a tunnel URL that already points
   * at the app UI (whether a bare public origin, or a guard/mint link with a
   * token). The caller builds it; this module only picks the winner.
   */
  tunnelUrl?: string | undefined
}

/** Strip a leading `/` and reject a path that escapes the app's UI route. */
export function normalizeAppPath(path: string | undefined): string {
  const raw = (path ?? "").trim().replace(/^\/+/, "")
  if (raw === "") return ""
  // No scheme, no `..`, no backslash, no control chars — a UI sub-path only.
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.includes("..") || raw.includes("\\") || /[\u0000-\u001f]/.test(raw)) {
    throw new Error(`normalizeAppPath: refuses a path outside the app UI: ${JSON.stringify(path)}`)
  }
  return raw
}

/** Validate an app id used as a URL segment. */
export function assertAppId(appId: string): string {
  if (!APP_ID_RE.test(appId)) {
    throw new Error(`assertAppId: invalid app id ${JSON.stringify(appId)}`)
  }
  return appId
}

/**
 * The permanent, never-expiring URL of an app UI on a paired device:
 * `<publicBase>/d/<routeId>/apps/<appId>/ui/<path>`.
 */
export function permanentDeviceAppUrl(input: {
  publicBase: string
  routeId: string
  appId: string
  path?: string | undefined
}): string {
  const base = trimTrailingSlash(input.publicBase)
  const appId = assertAppId(input.appId)
  if (!/^[A-Za-z0-9._-]+$/.test(input.routeId)) {
    throw new Error(`permanentDeviceAppUrl: invalid route id ${JSON.stringify(input.routeId)}`)
  }
  const path = normalizeAppPath(input.path)
  const suffix = path === "" ? "" : `/${path}`
  return `${base}/d/${input.routeId}/apps/${appId}/ui${suffix}`
}

/**
 * Apply the product rule: the permanent device route when a device is paired
 * and its public base is known; else the tunnel fallback; else `none` (with a
 * reason the caller can surface).
 */
export function resolveAppShareLink(input: ResolveAppShareLinkInput): AppShareLink {
  const routeId = input.routeId?.trim()
  const publicBase = input.publicBase?.trim()
  if (routeId && publicBase) {
    try {
      return { kind: "device", url: permanentDeviceAppUrl({ publicBase, routeId, appId: input.appId, path: input.path }) }
    } catch (err) {
      // A malformed app path must not silently fall through to an ephemeral
      // link: report it instead.
      return { kind: "none", reason: err instanceof Error ? err.message : String(err) }
    }
  }
  const tunnel = input.tunnelUrl?.trim()
  if (tunnel) return { kind: "tunnel", url: tunnel }
  return {
    kind: "none",
    reason: routeId && !publicBase
      ? "a device route needs the daemon's public base (AGENTPROTO_PUBLIC_HTTP_ORIGIN)"
      : "no paired device and no tunnel link available",
  }
}

// ── chat marker → buttons ───────────────────────────────────────────────

/** A button a chat adapter can render (Telegram `web_app`, an inline URL). */
export interface AppLinkButton {
  label: string
  url: string
  /** Render as a Telegram Mini App button (`web_app`) when the adapter can. */
  webApp: boolean
}

export interface ParsedAppMarkers {
  /** The message body with every `[[app: …]]` marker removed. */
  text: string
  buttons: AppLinkButton[]
}

/** `[[app: Label | appId | path]]` — the label may itself contain `|`? No:
 *  exactly three pipe-separated fields, label first. Whitespace is trimmed. */
const MARKER_RE = /\[\[\s*app\s*:\s*([^\]|]+?)\s*\|\s*([^\]|]+?)\s*(?:\|\s*([^\]]*?)\s*)?\]\]/gi

/**
 * Resolve the generic app buttons in a message body. `buildUrl` turns
 * `{ appId, path }` into a URL with the daemon's one link rule (see
 * {@link resolveAppShareLink}); returning `undefined` drops that marker
 * (nothing to link to). Adapters that support Mini App buttons set
 * `webApp: true` on the button; the runtime does not assume any one chat
 * provider.
 */
export function parseAppMarkers(
  body: string,
  buildUrl: (input: { appId: string; path: string }) => string | undefined,
): ParsedAppMarkers {
  const buttons: AppLinkButton[] = []
  const text = body.replace(MARKER_RE, (_match, labelRaw: string, appIdRaw: string, pathRaw?: string) => {
    const label = labelRaw.trim()
    const appId = appIdRaw.trim()
    let path = ""
    try {
      path = normalizeAppPath(pathRaw)
    } catch {
      return "" // a bad path drops the marker rather than leaking a bad URL
    }
    if (!APP_ID_RE.test(appId)) return ""
    let url: string | undefined
    try {
      url = buildUrl({ appId, path })
    } catch {
      url = undefined
    }
    if (!url) return ""
    buttons.push({ label: label || appId, url, webApp: true })
    return ""
  })
  // Collapse the blank lines a dropped marker may leave at the edge.
  return { text: text.replace(/^\s+|\s+$/g, ""), buttons }
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "")
}
