/**
 * Agent `on` scanner: re-read every `<workspace>/.agents/<id>/AGENT.md` and
 * turn each manifest's AIP-42 `on` map into resolved event bindings.
 *
 * The scanner never rejects and never touches the runner. It caches the last
 * result so `createReactionWiring` can read it synchronously on every
 * reconcile. A manifest that fails to load is logged and skipped; a manifest
 * whose `on` map is present but invalid becomes one refusal entry for the
 * whole agent, never a partial binding set.
 */

import { loadAgent } from "@agentproto/agent"
import { walkAgentCards } from "../routines/agent-card-walk.js"
import { isClerkTurnEndEntry } from "./clerk-on-entry.js"
import {
  hostEventRegistrations,
  resolveAgentOnBindings,
  type AppEventSource,
  type ResolvedEventBinding,
} from "./event-bindings.js"

const LOG_PREFIX = "[agent-on-scanner]"

export interface AgentOnScanError {
  agentId: string
  error: string
}

export interface AgentOnScanResult {
  bindings: ResolvedEventBinding[]
  /** One entry per agent whose `on` map was present but invalid; reported as refused `<agent-id>/on`. */
  errors: AgentOnScanError[]
}

export interface AgentOnScanner {
  /** Re-read every manifest of the workspace; replaces the cached result. Never rejects. */
  rescan(): Promise<AgentOnScanResult>
  /** The cached result of the last rescan (empty before the first). */
  current(): AgentOnScanResult
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function copy(result: AgentOnScanResult): AgentOnScanResult {
  return {
    bindings: result.bindings.slice(),
    errors: result.errors.map(entry => ({ ...entry })),
  }
}

function emptyResult(): AgentOnScanResult {
  return { bindings: [], errors: [] }
}

function hasEntries(on: unknown): boolean {
  if (on === undefined) return false
  if (typeof on !== "object" || on === null) return true
  return Object.keys(on).length > 0
}

/** An installed app as the scanner sees it: its declared events and the manifest paths of its bundled agents. */
export interface ScannedApp extends AppEventSource {
  readonly agents: readonly { readonly id: string; readonly path: string }[]
}

export function createAgentOnScanner(opts: {
  workspace: string
  /** Installed apps (from the app registry): their agents' `on:` maps are scanned and their declared events are registered. */
  apps?: () => readonly ScannedApp[]
  loadAgent?: typeof loadAgent
  log?: (line: string) => void
}): AgentOnScanner {
  const log = opts.log ?? ((line: string): void => console.warn(line))
  const load = opts.loadAgent ?? loadAgent
  const loggedLoadFailures = new Set<string>()
  let cached = emptyResult()

  return {
    current(): AgentOnScanResult {
      return copy(cached)
    },

    async rescan(): Promise<AgentOnScanResult> {
      try {
        const apps = opts.apps?.() ?? []
        const hostEvents = hostEventRegistrations(apps)
        const walk = await walkAgentCards({
          workspace: opts.workspace,
          apps,
          loadAgent: load,
        })

        for (const card of walk.unreadable) {
          const key = `${card.path}\u0000${card.error}`
          if (!loggedLoadFailures.has(key)) {
            loggedLoadFailures.add(key)
            log(`${LOG_PREFIX} skipped ${card.path}: ${card.error}`)
          }
        }

        const bindings: ResolvedEventBinding[] = []
        // Only a duplicate in the workspace is refused. Two apps shipping one id both bind under their own `app/<appId>/...` source.
        const errors: AgentOnScanError[] = walk.conflicts
          .filter(conflict => conflict.kind === "workspace-duplicate")
          .map(conflict => ({ agentId: conflict.agentId, error: conflict.error }))
        const appById = new Map(apps.map(app => [app.appId, app]))

        // Workspace agents: binding source `<agentId>/on/<event>/<index>`.
        // Agents bundled in installed apps: `app/<appId>/<agentId>/<index>`.
        // AIP-71 does not let an app's agent bind to another app's events: only the host list and its own app's declared names are registered for it.
        // The same app listing one agent id more than once binds only the first card (same binding ids otherwise); the others are refused, as a workspace duplicate is.
        const seenInApp = new Set<string>()
        for (const card of walk.readable) {
          const { agentId, handle, origin } = card
          if (origin.kind === "app") {
            const source = `app/${origin.appId}/${agentId}`
            if (seenInApp.has(source)) {
              if (hasEntries(handle.on)) errors.push({ agentId: source, error: "duplicate agent id" })
              continue
            }
            seenInApp.add(source)
          }
          if (!hasEntries(handle.on)) continue
          const app = origin.kind === "app" ? appById.get(origin.appId) : undefined
          try {
            const resolved =
              origin.kind === "app" && app
                ? resolveAgentOnBindings(agentId, handle.on, {
                    hostEvents: hostEventRegistrations([app]),
                    appId: app.appId,
                  })
                : // The clerk's turn-end entry is read at spawn (it enables the clerk
                  // hook); it is not a reaction binding, so it must not reach the
                  // wiring and be refused there as an unsupported event.
                  resolveAgentOnBindings(agentId, handle.on, { hostEvents }).filter(
                    binding =>
                      !(
                        "action" in binding.target &&
                        isClerkTurnEndEntry(binding.event.event, binding.target.action)
                      ),
                  )
            bindings.push(...resolved)
          } catch (err) {
            errors.push({
              agentId: origin.kind === "app" ? `app/${origin.appId}/${agentId}` : agentId,
              error: messageOf(err),
            })
          }
        }

        cached = { bindings, errors }
        return copy(cached)
      } catch (err) {
        log(`${LOG_PREFIX} rescan failed: ${messageOf(err)}`)
        return copy(cached)
      }
    },
  }
}
