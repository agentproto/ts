import { Outlet, createHashHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router"

import { DashboardRoute } from "./routes/dashboard"

const rootRoute = createRootRoute({ component: Outlet })

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: DashboardRoute,
})

// Hash routes work on static hosts without server rewrite rules.
export const router = createRouter({
  routeTree: rootRoute.addChildren([indexRoute]),
  history: createHashHistory(),
})

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router
  }
}
