import type { StringKey } from "./strings/index.js"

export interface Route {
  id: string
  /** Label of the navigation entry. */
  nav: StringKey
  /** Title of the page. */
  title: StringKey
  /** Inline icon of the bottom bar. */
  icon: string
}

const icon = (d: string) =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="${d}"/></svg>`

// One line per page.
export const ROUTES: Route[] = [
  { id: "inbox", nav: "nav.inbox", title: "page.inbox.title", icon: icon("M4 5h16v14H4zM4 13h5l1 2h4l1-2h5") },
  { id: "history", nav: "nav.history", title: "page.history.title", icon: icon("M12 7v5l3 2M4 12a8 8 0 1 0 2.3-5.7M4 4v4h4") },
  { id: "rules", nav: "nav.rules", title: "page.rules.title", icon: icon("M4 6h16M4 12h10M4 18h6") },
  { id: "more", nav: "nav.more", title: "page.more.title", icon: icon("M5 12h.01M12 12h.01M19 12h.01") },
]

export const DEFAULT_ROUTE = ROUTES[0]!.id

export function routeFromHash(hash: string): Route {
  const id = hash.replace(/^#\/?/, "")
  return ROUTES.find(r => r.id === id) ?? ROUTES[0]!
}
