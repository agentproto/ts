/**
 * Routing predicate for the app UI page, shared by the page handler and the
 * tunnel-auth static-shell exemption (`isAppUiShellRequest`) so the two can
 * never disagree about which paths are "the page".
 *
 * An installed app's page is served at `/apps/<id>/ui` (optional trailing
 * slash) and, for an app that renders several views from one page and reads
 * its own location, at a bounded set of sub-paths below it:
 * `/apps/<id>/ui/<a>/<b>/...`. Sub-paths answer with the very same page, the
 * same headers and the same access control as `/ui`.
 *
 * The sub-path grammar is deliberately narrow: at most `MAX_SUBPATH_SEGMENTS`
 * segments, each `[A-Za-z0-9._~-]{1,64}`, no `.`/`..`-only segment, and none of
 * the names that own a route or a guard (`assets`, `tool-call`,
 * `external-blob`, `manifest*`, `icon*`, `ui`). Percent-escapes are never
 * decoded inside a sub-path, so `%2e%2e` and `%2f` simply fail the grammar.
 */

export const MAX_SUBPATH_SEGMENTS = 4
const SEGMENT_RE = /^[A-Za-z0-9._~-]{1,64}$/
const RESERVED_SEGMENTS = new Set(["assets", "tool-call", "external-blob", "ui"])

/** Legacy exact page route: `(.+)` (not `[^/]+`) because appIds are
 *  `@scope/name`, so both the literal-slash and the %2F-encoded spelling
 *  route; optional trailing slash for a basepath-mounted SPA's reload. */
const PAGE_RE = /^\/apps\/(.+)\/ui\/?$/
/** Sub-path form: the appId stops at the FIRST `/ui` segment. */
const SUBPATH_RE = /^\/apps\/(.+?)\/ui\/(.+?)\/?$/

/** The segment rules as data, for the page bridge: it asks for an opening code only for a path that is served as a page. */
export const UI_SUBPATH_RULES = { max: MAX_SUBPATH_SEGMENTS, segment: SEGMENT_RE.source, reserved: [...RESERVED_SEGMENTS] } as const

function segmentAllowed(segment: string): boolean {
  if (!SEGMENT_RE.test(segment)) return false
  if (/^\.+$/.test(segment)) return false
  const lower = segment.toLowerCase()
  if (RESERVED_SEGMENTS.has(lower)) return false
  if (lower.startsWith("manifest") || lower.startsWith("icon")) return false
  return true
}

export interface AppUiPagePath {
  /** The appId exactly as spelled in the path (not percent-decoded). */
  readonly rawAppId: string
  /** Validated sub-path segments below `/ui`; empty for `/ui` itself. */
  readonly subpath: readonly string[]
}

/** Parse a request path (no query string) as the app UI page, or undefined. */
export function parseAppUiPagePath(path: string): AppUiPagePath | undefined {
  const exact = PAGE_RE.exec(path)
  if (exact) {
    // An appId that itself holds a `ui` segment is ambiguous with a sub-path
    // (`/apps/x/ui/i/y/ui`): refuse it rather than let the greedy group win.
    // An id whose LAST segment is `ui` (`@scope/ui`) kept routing before
    // sub-paths existed, so it still does.
    const idSegments = exact[1]!.split("/")
    const ambiguous = idSegments.slice(0, -1).includes("ui")
    return ambiguous ? undefined : { rawAppId: exact[1]!, subpath: [] }
  }
  const sub = SUBPATH_RE.exec(path)
  if (!sub) return undefined
  const rawAppId = sub[1]!
  if (rawAppId.split("/").includes("ui")) return undefined
  const segments = sub[2]!.split("/")
  if (segments.length > MAX_SUBPATH_SEGMENTS) return undefined
  if (!segments.every(segmentAllowed)) return undefined
  return { rawAppId, subpath: segments }
}

/**
 * Relative URL from an app UI page to its own `tool-call` route
 * (`/apps/<id>/tool-call`). It is relative, never absolute, so that any mount
 * prefix the browser sees in front of `/apps/...` (a reverse proxy or tunnel
 * that serves the app under `/<prefix>/apps/<id>/...`) is kept when the
 * browser resolves it. The number of `../` hops follows from the page URL:
 * the browser drops the last path segment (the document), so a page without a
 * trailing slash needs one hop per sub-path segment (`/ui/a/b` is in
 * `/ui/a/`, two hops reach `/apps/<id>/`) and a page with a trailing slash
 * needs one more, including the root `/ui/` page.
 *
 * Known limits (the target is resolved by the browser, not the server): a page
 * that rewrites its address bar (adds or drops the trailing slash) before the
 * first call, or that sets its own `<base href>`, resolves the target against
 * that URL instead, and lands one or more levels off. Such a page must call
 * the app route itself, or avoid `<base>`.
 *
 * `/ui` without a trailing slash uses the bridge default `./tool-call`.
 * This function returns undefined for that form and for non-page paths.
 */
export function appUiBridgeTarget(path: string): string | undefined {
  const parsed = parseAppUiPagePath(path)
  if (!parsed) return undefined
  const hops = parsed.subpath.length + (path.endsWith("/") ? 1 : 0)
  return hops === 0 ? undefined : `${"../".repeat(hops)}tool-call`
}

/**
 * The sub-path of an owner-opening address (`/apps/<id>/open/telegram/<page>`): the same segment rules as a page below `/ui`, which are
 * those of `ui.remote.page`. Empty list for no sub-path; `undefined` when a segment is not allowed or there are too many.
 */
export function parseOpenSubpath(rest: string | undefined): readonly string[] | undefined {
  if (rest === undefined || rest === "") return []
  const segments = rest.split("/")
  if (segments.length > MAX_SUBPATH_SEGMENTS || !segments.every(segmentAllowed)) return undefined
  return segments
}
