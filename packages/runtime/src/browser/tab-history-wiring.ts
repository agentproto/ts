/**
 * Gateway-side wiring for the durable browser tab history:
 *
 *   - creates the history under the gateway's persistence switch;
 *   - wraps the imported-MCP result hook so Bureau tab listings are recorded
 *     (complete listings close missing tabs; filtered ones only add notes)
 *     before approvals inspect the result;
 *   - closes the session's open tabs after its Bureau token is revoked.
 *
 * Kept outside `index.ts` so the frozen gateway entrypoint only gains small
 * single-purpose lines.
 */

import type { ProxyResultHook } from "../mcp/proxy.js"
import { createBrowserTabHistory, type BrowserTabHistory } from "./browser-tab-history.js"
import { withBrowserTabHistoryResultHook } from "./session-browsers.js"

export interface GatewayBrowserTabs {
  history: BrowserTabHistory
  wrapResultHook(next: ProxyResultHook): ProxyResultHook
  closeSession(sessionId: string): void
}

export interface GatewayBrowserTabsOptions {
  persist?: boolean
  /** Imported MCP alias of Bureau. Default: resolved from config. */
  resolveAlias?: () => Promise<string>
  now?: () => number
}

export function createGatewayBrowserTabs(opts: GatewayBrowserTabsOptions = {}): GatewayBrowserTabs {
  const history = createBrowserTabHistory({ persist: opts.persist })
  return {
    history,
    wrapResultHook: next =>
      withBrowserTabHistoryResultHook(history, next, {
        ...(opts.resolveAlias ? { resolveAlias: opts.resolveAlias } : {}),
        ...(opts.now ? { now: opts.now } : {}),
      }),
    closeSession: sessionId => history.closeSession(sessionId),
  }
}
