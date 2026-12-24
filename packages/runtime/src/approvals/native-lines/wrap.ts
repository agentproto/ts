/**
 * The one place the native lines are applied: a wrapper around the adapter resolver, so a launch, a restart, a resume and a boot reattach
 * (every one resolves the adapter and calls `startSession`) get the same lines, computed once from the rules read at that moment. It does
 * nothing for any adapter but Claude Code, and nothing for a session no written rule touches (its `startSession` input is passed on as is).
 */

import { SESSION_ID_ENV } from "../../sessions/env.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { installedCallGate } from "../call-gate/installed.js"
import { installedNativeLines } from "./installed.js"
import { NATIVE_HARNESS, nativeLinesFor, rulesLookFor } from "./calc.js"

export function withNativeLines(resolve: AgentAdapterResolver, log: (line: string) => void = line => console.warn(line)): AgentAdapterResolver {
  return async slug => {
    const adapter = await resolve(slug)
    if (adapter === null || slug !== NATIVE_HARNESS) return adapter
    return {
      ...adapter,
      async startSession(opts) {
        const reader = installedNativeLines()
        const gate = installedCallGate()
        const sessionId = opts.env?.[SESSION_ID_ENV]
        if (reader === undefined || gate === undefined || sessionId === undefined) return adapter.startSession(opts)
        let lines
        try {
          lines = await nativeLinesFor(reader, sessionId)
        } catch (err) {
          // Not read: the session starts as it did before, and says why.
          log(`[native-lines] ${sessionId}: the rules could not be turned into lines (${err instanceof Error ? err.message : String(err)}); the session starts without them`)
          return adapter.startSession(opts)
        }
        if (lines.settings === undefined) return adapter.startSession(opts)
        if (lines.note !== undefined) log(`[native-lines] ${sessionId}: ${lines.note}; this session asks the daemon about every tool call`)
        // An operator's `permissionHold` keeps priority: everything is held already, only the lines are added.
        const held = opts.permissionHold === true
        const session = await adapter.startSession({ ...opts, nativeSettings: lines.settings, ...(held ? {} : { rulesLook: rulesLookFor(gate, sessionId) }) })
        return held ? session : Object.assign(session, { heldByRules: true })
      },
    }
  }
}
