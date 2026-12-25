/**
 * The one place the native lines are applied: a wrapper around the adapter resolver, so a launch, a restart, a resume and a boot reattach
 * (every one resolves the adapter and calls `startSession`) get the same lines, computed once from the rules read at that moment. It does
 * nothing for any adapter but Claude Code, and nothing for a session no written rule touches (its `startSession` input is passed on as is).
 *
 * The identity the rules read is the one the launch gives (`launchIdentity`) when the session has no descriptor yet, else the
 * descriptor's. It is never read from the environment: the agent or the caller can put anything there.
 */

import { appHarnessMessage } from "../../harness-slug-hint.js"
import { SESSION_ID_ENV } from "../../sessions/env.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { installedCallGate } from "../call-gate/installed.js"
import { installedNativeLines } from "./installed.js"
import { NATIVE_HARNESSES, nativeLinesFor, releaseFor, rulesLookFor } from "./calc.js"
import { appliedFrom, appliedFromAdapter, appliedWithoutLines, recordAppliedLines, type AdapterLinesReport } from "./applied.js"

type StartOptions = Parameters<NonNullable<Awaited<ReturnType<AgentAdapterResolver>>>["startSession"]>[0]

/** The launch identity is for this wrapper alone: an adapter never receives it. */
function withoutLaunchIdentity(opts: StartOptions): StartOptions {
  if (opts.launchIdentity === undefined) return opts
  const { launchIdentity: _given, ...rest } = opts
  return rest
}

export function withNativeLines(resolve: AgentAdapterResolver, log: (line: string) => void = line => console.warn(line)): AgentAdapterResolver {
  return async slug => {
    const adapter = await resolve(slug)
    if (adapter === null) return adapter
    // Fs zones are only ever an app's. Every entry path refuses this harness before it gets here; this one catches a path that forgot to.
    const appHarness = appHarnessMessage(slug)
    if (!NATIVE_HARNESSES.includes(slug)) {
      return {
        ...adapter,
        async startSession(opts) {
          if (appHarness !== undefined && opts.fsZones !== undefined) throw new Error(appHarness)
          return adapter.startSession(withoutLaunchIdentity(opts))
        },
      }
    }
    return {
      ...adapter,
      async startSession(given) {
        const opts = withoutLaunchIdentity(given)
        const reader = installedNativeLines()
        const gate = installedCallGate()
        const sessionId = opts.env?.[SESSION_ID_ENV]
        if (reader === undefined || gate === undefined || sessionId === undefined) return adapter.startSession(opts)
        // No descriptor and no identity given: the session is read as one with no identity, and that is said, never silent.
        if (given.launchIdentity === undefined && !reader.knows(sessionId)) {
          log(`[native-lines] ${sessionId}: started with no identity and no descriptor; its lines are computed as for a session with no identity`)
        }
        let lines
        try {
          lines = await nativeLinesFor(reader, sessionId, given.launchIdentity, slug)
        } catch (err) {
          // Not read: the session starts as it did before, and says why.
          log(`[native-lines] ${sessionId}: the rules could not be turned into lines (${err instanceof Error ? err.message : String(err)}); the session starts without them`)
          const started = await adapter.startSession(opts)
          recordAppliedLines(sessionId, appliedWithoutLines(opts.permissionHold === true))
          return started
        }
        if (lines.note !== undefined) log(`[native-lines] ${sessionId}: ${lines.note}; this session asks the daemon about every tool call`)
        // Nothing to send and nothing the rules keep for the daemon: the session starts as it did before, and is recorded as such.
        if (lines.settings === undefined && !lines.retained) {
          const started = await adapter.startSession(opts)
          recordAppliedLines(sessionId, appliedFrom(lines, opts.permissionHold === true ? "operator" : "none"))
          return started
        }
        // An operator's `permissionHold` keeps priority: everything is held already, only the lines are added.
        const held = opts.permissionHold === true
        // A rule that cannot be spelled as a line is kept for the daemon: no line, and it is said.
        if (lines.settings === undefined) {
          log(`[native-lines] ${sessionId}: a rule has no native line; ` + (held ? "every request is already held by the operator's permissionHold, so the daemon judges it when the harness asks" : "it applies only when the harness asks the question"))
        }
        // Held by the operator: a question only our own line raised is released (the report is read when the request comes, once the session exists).
        let started: { nativeLinesReport?: { releasable?: string[] } } | undefined
        const session = await adapter.startSession({
          ...opts,
          ...(held && slug === "opencode" ? { holdRelease: releaseFor(gate, sessionId, slug, reader, () => started?.nativeLinesReport?.releasable, () => opts.cwd) } : {}),
          ...(lines.settings !== undefined ? { nativeSettings: lines.settings } : {}),
          ...(held ? {} : { rulesLook: rulesLookFor(gate, sessionId, slug, reader) }),
        })
        started = session as typeof started
        // Recorded once the harness has started: a start that failed leaves the previous record as it was.
        const heldBy = held ? "operator" : "rules"
        const report = (session as { nativeLinesReport?: AdapterLinesReport }).nativeLinesReport
        recordAppliedLines(sessionId, report !== undefined ? appliedFromAdapter(slug, lines, heldBy, report) : { ...appliedFrom(lines, heldBy), harness: slug })
        return held ? session : Object.assign(session, { heldByRules: true })
      },
    }
  }
}

/** The options of a gateway with its adapter resolver wrapped (none given: the options as they are). */
export function withNativeLinesOptions<T extends { resolveAgentAdapter?: AgentAdapterResolver | undefined }>(opts: T): T {
  return opts.resolveAgentAdapter ? { ...opts, resolveAgentAdapter: withNativeLines(opts.resolveAgentAdapter) } : opts
}
