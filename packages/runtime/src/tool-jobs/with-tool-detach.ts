/**
 * `withToolDetach`: the registration proxy that turns a long tool call into a
 * tool job (docs/design/tool-call-detach.md, sections 2 to 3).
 *
 * Same seam as `withToolDenyGate` and `withDeferredTools`: a `Proxy` on the
 * per-request `McpServer` that intercepts `server.tool` / `server.registerTool`.
 * It is installed ON TOP of the gated server, so the chain on a call is
 * `denyGate( detach( handler ) )`: a refusal returns before this code runs and
 * never becomes a job.
 *
 * On a call it resolves the mode, starts the handler inside the job registry,
 * and races the handler against `afterMs` and the request's abort signal:
 *  - handler first: its result, untouched, and the job is dropped (no file);
 *  - timer first: the job is marked detached and the call returns the
 *    `DetachedResult` of section 2.3. The handler keeps running with an abort
 *    signal owned by the job, not by the request.
 *
 * Structural floor enforced here, whatever the resolver says: a tool that
 * declares an `outputSchema` or a UI resource (`_meta.ui`) is never wrapped, except that a
 * UI tool of the run table (`wrapsUiTool`) is wrapped: its immediate and non-waiting results
 * are untouched, and only a detached call has no panel. An `outputSchema` always bypasses.
 * The rest of the floor (no caller, tool-job tools, approval resolution,
 * agent tasks, input-required, job cap) lives in the resolver.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { runWithDetachMode } from "./detach-context.js"
import { WaitReleasedError, type ToolJobHandle, type WaitDetachAdapter } from "./wait-adapters.js"
import { currentTurnTaskReservation } from "../lifecycle/turn-task-context.js"
import {
  DETACHED_HINT,
  DETACH_META_KEY,
  MAX_OPEN_TOOL_JOBS_PER_SESSION,
  type DetachMode,
  type DetachResolution,
  type DetachResolveInput,
  type DetachSetting,
  type DetachedResult,
  type ToolJobRegistry,
} from "./types.js"

/** Per-call settings the resolver needs besides what the wrapper knows. */
export interface ToolDetachSettings {
  /** The session's `detach` spawn option (layer 2). */
  session?: DetachSetting
  /** `tools.detach` (layer 3). */
  config?: Readonly<Record<string, DetachSetting>>
  /** `tools.detachDefault` (layer 5). */
  hostDefault?: DetachSetting
}

export interface ToolDetachOptions {
  /** Trusted caller of this request. The proxy is never installed without one. */
  callerSessionId: string
  registry: ToolJobRegistry
  /** The resolution function (`resolveDetach` of `detach-config.ts`). */
  resolve: (input: DetachResolveInput) => DetachResolution
  /** True for the tools of the built-in defaults table: only those get the
   *  optional `detach` argument injected into their input schema. */
  injectsArgument: (tool: string) => boolean
  /** True for a tool of the run table: it is wrapped even when it declares `_meta.ui` (an
   *  `outputSchema` still bypasses). Absent: a UI tool is never wrapped. */
  wrapsUiTool?: (tool: string) => boolean
  /** The config layers, read SYNCHRONOUSLY on the hot path (a cached value the host refreshes in
   *  the background): no config I/O is ever awaited before a handler that resolves to `never`.
   *  A throw is treated as "no settings". */
  settings?: () => ToolDetachSettings | undefined
  /** True when the daemon can wake this caller with a prompt. Evaluated at call time. Absent: yes. */
  isCallerWakeable?: (callerSessionId: string) => boolean
  /** True when the caller's deny grants refuse `tool_job_get` on this mount. */
  jobToolsDenied?: () => boolean
  /** Called only for a call that would detach: true keeps it synchronous (e.g. an imported tool
   *  known to return a UI resource). */
  staysSynchronous?: (tool: string, args: Record<string, unknown>) => Promise<boolean> | boolean
  /** Scrubs secrets before the arguments are stored on the job. Default: drops
   *  nothing, so a caller that stores arguments must pass one. */
  redactArgs?: (tool: string, args: Record<string, unknown>) => Record<string, unknown>
  /** The target a call really addresses, for the config layer (`<alias>/<tool>`, `app:<id>/<tool>`). */
  configTargetOf?: (tool: string, args: Record<string, unknown>) => string | undefined
  /** True for a call whose work runs on an upstream MCP server (an imported tool): aborting it only
   *  cancels the local request, so `stopped` is reported as `"unknown"`, never `true`. */
  isUpstreamCall?: (tool: string, args: Record<string, unknown>) => boolean
  /** Short label for the waiting-on views. Default: the tool name. */
  labelOf?: (tool: string, args: Record<string, unknown>) => string | undefined
  /** The wait adapter of a tool (`waitAdapterOf` of `wait-adapters.ts`). A call to such a tool that
   *  reaches the threshold is converted to a subscription instead of keeping its handler alive. */
  waitAdapterOf?: (tool: string) => WaitDetachAdapter | undefined
}

interface HandlerState {
  settled: Promise<void>
  done: boolean
  /** The work runs on an upstream server: a local abort does not prove it stopped. */
  upstream: boolean
  /** The pending cleanup of this entry after a cancel; cleared when the handler settles. */
  dropTimer?: ReturnType<typeof setTimeout>
}

/** Detached handlers by job id, so `tool_job_cancel` can tell whether the work really stopped. */
const handlers = new Map<string, HandlerState>()

/**
 * After a cancel: did the handler actually finish within `waitMs`? `undefined` when the job is not
 * one of this wrapper's. A tool that ignores its abort signal keeps running: `false`. A call whose
 * work runs upstream (an imported tool) is `"unknown"` even when the local call ended.
 */
export async function handlerStopped(jobId: string, waitMs: number): Promise<boolean | "unknown" | undefined> {
  const h = handlers.get(jobId)
  if (!h) return undefined
  if (h.done) return h.upstream ? "unknown" : true
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>(r => {
    timer = setTimeout(r, waitMs)
    timer.unref?.()
  })
  await Promise.race([h.settled, timeout])
  if (timer) clearTimeout(timer)
  // Not ended within the wait: an upstream call is still "unknown" (the abort was advisory).
  if (!h.done) return h.upstream ? "unknown" : false
  return h.upstream ? "unknown" : true
}

/** Servers already wrapped (and the proxies returned for them): install once. */
const installed = new WeakSet<object>()

const DETACH_ARG = "detach"
const MODES: readonly DetachMode[] = ["auto", "never", "always"]

const isMode = (v: unknown): v is DetachMode => typeof v === "string" && (MODES as readonly string[]).includes(v)
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isZodType = (v: unknown): boolean => isRecord(v) && ("_zod" in v || "_def" in v)
/** A zod raw shape: a plain object whose every value is a zod type. */
const isRawShape = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) && !isZodType(v) && Object.values(v).every(isZodType)

function detachArgSchema(): z.ZodType {
  return z
    .enum(["auto", "never", "always"])
    .optional()
    .describe(
      "Detach override for this call. `auto`: if the call is still running after the threshold it returns a job id and you are prompted with the result later. `never`: wait for the result. `always`: return a job id at once.",
    )
}

function metaMode(meta: unknown): DetachMode | DetachSetting | undefined {
  if (!isRecord(meta)) return undefined
  const v = meta[DETACH_META_KEY]
  if (isMode(v)) return v
  if (isRecord(v) && isMode(v.mode)) {
    return { mode: v.mode, ...(typeof v.afterMs === "number" ? { afterMs: v.afterMs } : {}) }
  }
  return undefined
}

type Handler = (...args: unknown[]) => unknown

interface Prepared {
  rest: unknown[]
  /** The ORIGINAL handler was registered with an input schema: it takes `(args, extra)`, else `(extra)`. */
  hadSchema: boolean
  /** The schema the SDK sees has inputs (original or injected): it calls the wrapper `(args, extra)`. */
  sdkArgs: boolean
  /** The `detach` argument was added to the schema and must be stripped. */
  injected: boolean
  /** The tool declares an outputSchema, or a UI resource and is not a run-table tool (`wrapsUiTool`): pass it through. */
  bypass: boolean
}

/** Rewrite the registration arguments (everything after the name) of `tool()`. */
function prepareTool(rest: unknown[], inject: boolean): Prepared {
  const last = rest.length - 1
  const middle = rest.slice(0, last)
  const out = [...rest]
  let shapeIdx = -1
  let annotationsIdx = -1
  for (let i = 0; i < middle.length; i++) {
    const v = middle[i]
    if (typeof v === "string") continue
    if (isRawShape(v) && shapeIdx < 0 && annotationsIdx < 0) shapeIdx = i
    else if (isRecord(v) && annotationsIdx < 0) annotationsIdx = i
  }
  const hadSchema = shapeIdx >= 0
  if (!inject) return { rest: out, hadSchema, sdkArgs: hadSchema, injected: false, bypass: false }
  if (hadSchema) {
    const shape = middle[shapeIdx] as Record<string, unknown>
    if (DETACH_ARG in shape) return { rest: out, hadSchema, sdkArgs: true, injected: false, bypass: false }
    out[shapeIdx] = { ...shape, [DETACH_ARG]: detachArgSchema() }
    return { rest: out, hadSchema, sdkArgs: true, injected: true, bypass: false }
  }
  const at = annotationsIdx >= 0 ? annotationsIdx : last
  out.splice(at, 0, { [DETACH_ARG]: detachArgSchema() })
  return { rest: out, hadSchema: false, sdkArgs: true, injected: true, bypass: false }
}

/** Rewrite the config of `registerTool(name, config, cb)`. */
function prepareRegister(
  config: unknown,
  inject: boolean,
  wrapUi = false,
): { config: unknown; hadSchema: boolean; sdkArgs: boolean; injected: boolean; bypass: boolean } {
  if (!isRecord(config)) return { config, hadSchema: false, sdkArgs: false, injected: false, bypass: false }
  const meta = config._meta
  const hasUi = isRecord(meta) && "ui" in meta
  if (config.outputSchema !== undefined || (hasUi && !wrapUi)) {
    const had = config.inputSchema !== undefined
    return { config, hadSchema: had, sdkArgs: had, injected: false, bypass: true }
  }
  const input = config.inputSchema
  const hadSchema = input !== undefined
  if (!inject) return { config, hadSchema, sdkArgs: hadSchema, injected: false, bypass: false }
  if (input === undefined) {
    return { config: { ...config, inputSchema: { [DETACH_ARG]: detachArgSchema() } }, hadSchema: false, sdkArgs: true, injected: true, bypass: false }
  }
  if (isRawShape(input) && !(DETACH_ARG in input)) {
    return { config: { ...config, inputSchema: { ...input, [DETACH_ARG]: detachArgSchema() } }, hadSchema, sdkArgs: true, injected: true, bypass: false }
  }
  const extend = isRecord(input) ? (input as { extend?: unknown }).extend : undefined
  if (typeof extend === "function") {
    try {
      const extended = (extend as (s: unknown) => unknown).call(input, { [DETACH_ARG]: detachArgSchema() })
      return { config: { ...config, inputSchema: extended }, hadSchema, sdkArgs: true, injected: true, bypass: false }
    } catch {
      /* not an extendable object schema: leave it alone */
    }
  }
  return { config, hadSchema, sdkArgs: hadSchema, injected: false, bypass: false }
}

/** How long after a job abort the wrapper waits to see whether the handler really ended. */
const STOP_WAIT_MS = 3_000

/** After a job abort: persist whether the handler really stopped (unless a cancel already did). */
async function recordStopped(registry: ToolJobRegistry, jobId: string): Promise<void> {
  // A handler that ignores its signal never settles: drop its entry shortly after the wait
  // (`tool_job_cancel`, which reads it concurrently, has its own reference by then).
  const state = handlers.get(jobId)
  const dropTimer = setTimeout(() => handlers.delete(jobId), STOP_WAIT_MS + 1_000)
  dropTimer.unref?.()
  if (state) state.dropTimer = dropTimer
  const stopped = await handlerStopped(jobId, STOP_WAIT_MS)
  if (stopped === undefined || registry.get(jobId)?.stopped !== undefined) return
  await registry.markStopped(jobId, stopped)
}

/** The call was kept synchronous only because the session holds its maximum of open jobs: say so. */
function withJobCapNote(result: unknown): unknown {
  if (!isRecord(result)) return result
  const meta = isRecord(result._meta) ? result._meta : {}
  return {
    ...result,
    _meta: {
      ...meta,
      [DETACH_META_KEY]: { detached: false, reason: "job-cap", message: `This call ran synchronously: the session already holds ${MAX_OPEN_TOOL_JOBS_PER_SESSION} open tool jobs.` },
    },
  }
}

export function withToolDetach(server: McpServer, opts: ToolDetachOptions): McpServer {
  if (installed.has(server)) return server

  // Set when `tool_job_get` passes through this proxy: an outer subset / exclusion wrapper that drops
  // it never lets it reach here, so a mount without the read tool never detaches (design 3.1).
  let jobToolSeen = false
  const noteRegistration = (name: string): void => {
    if (name === "tool_job_get") jobToolSeen = true
  }

  const wrapHandler = (name: string, handler: Handler, p: { hadSchema: boolean; sdkArgs: boolean; injected: boolean }): Handler => {
    const targetId = `agentproto/${name}`
    return async (...a: unknown[]): Promise<unknown> => {
      const rawArgs = p.sdkArgs ? a[0] : undefined
      const extra = (p.sdkArgs ? a[1] : a[0]) as Record<string, unknown> | undefined
      const argsIn: Record<string, unknown> = isRecord(rawArgs) ? rawArgs : {}
      let callArg: DetachMode | undefined
      let args = argsIn
      if (p.injected && DETACH_ARG in argsIn) {
        const { [DETACH_ARG]: raw, ...stripped } = argsIn
        if (isMode(raw)) callArg = raw
        args = stripped
      }
      const invoke = (ex: unknown): unknown => (p.hadSchema ? handler(args, ex) : handler(ex))

      let settings: ToolDetachSettings | undefined
      try {
        settings = opts.settings?.()
      } catch {
        settings = undefined
      }
      const meta = metaMode(extra?._meta)
      const caller = opts.callerSessionId
      const openJobs = (): number => opts.registry.openCount(caller)
      const resolveWith = (openJobCount: number): DetachResolution =>
        opts.resolve({
          targetId,
          tool: name,
          args,
          ...(opts.configTargetOf?.(name, args) ? { configTargetId: opts.configTargetOf(name, args)! } : {}),
          callerSessionId: caller,
          ...(callArg ? { callArg } : {}),
          ...(meta !== undefined ? { meta } : {}),
          ...(settings?.session ? { session: settings.session } : {}),
          ...(settings?.config ? { config: settings.config } : {}),
          ...(settings?.hostDefault ? { hostDefault: settings.hostDefault } : {}),
          answeredAsTask: currentTurnTaskReservation() !== undefined,
          openJobCount,
          callerWakeable: opts.isCallerWakeable ? opts.isCallerWakeable(caller) : true,
          jobToolsAvailable: jobToolSeen && !(opts.jobToolsDenied?.() ?? false),
        })
      const resolution = resolveWith(openJobs())
      // The note says why a call that WOULD have detached ran synchronously: only then.
      const wouldDetach = (): boolean => resolveWith(0).mode !== "never"
      if (resolution.mode === "never") {
        const out = await invoke(extra)
        return resolution.reason === "job-cap" && wouldDetach() ? withJobCapNote(out) : out
      }
      if (opts.staysSynchronous && (await opts.staysSynchronous(name, args))) return invoke(extra)
      return detachFlow()

      async function detachFlow(): Promise<unknown> {
        const registry = opts.registry
        const requestSignal = extra?.signal instanceof AbortSignal ? extra.signal : undefined
        // The handler's own signal: follows the request until the call detaches,
        // then follows the job (cancel, session kill, boot sweep).
        const handlerCtl = new AbortController()
        const onRequestAbort = (): void => handlerCtl.abort(requestSignal?.reason)
        if (requestSignal) {
          if (requestSignal.aborted) onRequestAbort()
          else requestSignal.addEventListener("abort", onRequestAbort, { once: true })
        }
        const handlerExtra = { ...(extra ?? {}), signal: handlerCtl.signal }

        const adapter = opts.waitAdapterOf?.(name)
        let jobId: string | undefined
        let jobSignal: AbortSignal | undefined
        let converted = false
        // First outcome wins, whoever brings it: a handler result, `settle`, `fail`, `timeOut`, a failed
        // subscribe. The registry status flips a microtask later, so it cannot arbitrate by itself.
        let decided = false
        const decide = (apply: () => void): void => {
          if (decided) return
          decided = true
          apply()
        }
        let gate: { resolve: (v: unknown) => void; reject: (e: unknown) => void } | undefined
        let handlerSettled: Promise<void> | undefined
        const { job, promise, settled } = registry.start({
          callerSessionId: opts.callerSessionId,
          tool: name,
          targetId,
          args: opts.redactArgs ? opts.redactArgs(name, args) : args,
          ...(opts.labelOf?.(name, args) ? { label: opts.labelOf(name, args)! } : {}),
          run: async signal => {
            jobSignal = signal
            // The job's own abort (tool_job_cancel, session kill, boot sweep) stops the handler and
            // records whether it really ended.
            const onJobAbort = (): void => {
              handlerCtl.abort(signal.reason)
              if (jobId) void recordStopped(opts.registry, jobId)
            }
            if (signal.aborted) handlerCtl.abort(signal.reason)
            else signal.addEventListener("abort", onJobAbort, { once: true })
            const call = (): Promise<unknown> =>
              new Promise<unknown>(resolve => resolve(runWithDetachMode({ mode: resolution.mode, signal: handlerCtl.signal, jobSignal: signal }, () => invoke(handlerExtra))))
            if (!adapter) return await call()
            // A tool with a wait adapter: the job's promise is a gate, so that after conversion it can
            // settle through the handle as well as through a genuine handler result.
            const handlerRun = call()
            handlerSettled = handlerRun.then(
              () => undefined,
              () => undefined,
            )
            return await new Promise<unknown>((resolve, reject) => {
              gate = { resolve, reject }
              handlerRun.then(
                value => decide(() => resolve(value)),
                error => {
                  // After conversion the handler is released with a `WaitReleasedError`: that is not a failure.
                  if (converted && (error instanceof WaitReleasedError || error === handlerCtl.signal.reason)) return
                  decide(() => reject(error))
                },
              )
            })
          },
        })

        jobId = job.id
        const state: HandlerState = { done: false, settled: Promise.resolve(), upstream: opts.isUpstreamCall?.(name, args) === true }
        // `done` and the pending cancel cleanup follow the HANDLER (for a converted wait it ended at the
        // release); the removal of the entry follows the JOB, whatever the handler does.
        state.settled = (handlerSettled ?? promise).then(
          () => undefined,
          () => undefined,
        ).then(() => {
          state.done = true
          if (state.dropTimer) clearTimeout(state.dropTimer)
        })
        const forgetLater = (): void => {
          setTimeout(() => handlers.delete(job.id), 10 * 60_000).unref?.()
        }
        promise.then(forgetLater, forgetLater)
        handlers.set(job.id, state)

        /** Arm the adapter's subscription and release the handler, synchronously. */
        function convertWait(wait: WaitDetachAdapter, id: string): void {
          converted = true
          const signal = jobSignal ?? new AbortController().signal
          const handle: ToolJobHandle = {
            jobId: id,
            // The job's current caller: a restart moves the job to the successor row (design 5, Restart).
            get callerSessionId(): string {
              return job.callerSessionId
            },
            signal,
            settle: result => decide(() => gate?.resolve(result)),
            fail: error => decide(() => gate?.reject(error)),
            timeOut: reason =>
              decide(() => {
                opts.registry.timeOut(id, reason)
              }),
          }
          let subscribing: Promise<void>
          try {
            subscribing = Promise.resolve(wait.subscribe(args, handle))
          } catch (error) {
            subscribing = Promise.reject(error)
          }
          // A subscription that did not arm fails the job, which is then reported.
          subscribing.then(
            () => undefined,
            error => decide(() => gate?.reject(error)),
          )
          let unsubscribed = false
          const offMove = wait.retarget
            ? opts.registry.onCallerMoved((moved, from) => {
                if (moved.id !== id || unsubscribed) return
                try {
                  void Promise.resolve(wait.retarget?.(handle, from)).catch(() => undefined)
                } catch {
                  // The adapter owns its own cleanup; a failed re-point leaves the older notice path.
                }
              })
            : undefined
          const end = (): void => {
            if (unsubscribed) return
            unsubscribed = true
            offMove?.()
            signal.removeEventListener("abort", end)
            // Not gated on the `subscribe` promise: the adapter armed everything before its first
            // await (rule 2), and a promise that never settles must not hold the cleanup back. Wait
            // for the job's settle listeners first, so the report observes the outcome before
            // unsubscribe drops the wake.
            void (async () => {
              try {
                await settled
                await wait.unsubscribe(handle)
              } catch {
                // Never throws into the job (a synchronous throw included): the adapter owns its cleanup.
              }
            })()
            // The job is over: let go of the gate (a late handler result is ignored).
            gate?.resolve(undefined)
          }
          promise.then(end, end)
          if (signal.aborted) end()
          else signal.addEventListener("abort", end, { once: true })
          // Release the blocking wait. A handler with nothing to return throws this reason; a value
          // it returns instead is a genuine result and settles the job.
          handlerCtl.abort(new WaitReleasedError())
        }

        type Outcome = { kind: "done"; value: unknown } | { kind: "error"; error: unknown } | { kind: "timer" } | { kind: "aborted" }
        const outcome = await new Promise<Outcome>(resolve => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const finish = (o: Outcome): void => {
            if (timer) clearTimeout(timer)
            requestSignal?.removeEventListener("abort", onAbort)
            resolve(o)
          }
          const onAbort = (): void => finish({ kind: "aborted" })
          if (resolution.mode === "always") {
            finish({ kind: "timer" })
            return
          }
          timer = setTimeout(() => finish({ kind: "timer" }), resolution.afterMs)
          promise.then(
            value => finish({ kind: "done", value }),
            error => finish({ kind: "error", error }),
          )
          requestSignal?.addEventListener("abort", onAbort, { once: true })
        })

        if (outcome.kind === "done") {
          requestSignal?.removeEventListener("abort", onRequestAbort)
          registry.drop(job.id)
          return outcome.value
        }
        if (outcome.kind === "error") {
          requestSignal?.removeEventListener("abort", onRequestAbort)
          registry.drop(job.id)
          throw outcome.error
        }
        if (outcome.kind === "aborted") {
          // The request is gone and nobody is waiting: stop the work, keep nothing.
          handlerCtl.abort(requestSignal?.reason)
          registry.drop(job.id)
          promise.catch(() => undefined)
          throw new Error(`${name}: request aborted`)
        }
        // Timer first. From here the handler follows the job, not the request.
        requestSignal?.removeEventListener("abort", onRequestAbort)
        promise.catch(() => undefined)
        // Only a call that really detaches takes a slot: the check and `markDetached`'s synchronous
        // start (which counts the job as open) have no await in between, so parallel calls cannot
        // all pass the cap.
        // The job's current caller: a handover may have moved it to a successor while it was inside the threshold.
        const capped = registry.openCount(job.callerSessionId) >= MAX_OPEN_TOOL_JOBS_PER_SESSION
        // An adapter may know that nothing will ever wake the caller (`canDetach`): the call then stays
        // synchronous like a capped one, without the cap note. A throw counts as false.
        let waitable = true
        if (adapter?.canDetach && !capped) {
          try {
            waitable = adapter.canDetach(args, job.callerSessionId) !== false
          } catch {
            waitable = false
          }
        }
        const stays = capped || !waitable
        // A wait tool whose job is still running is converted to a subscription (design 5): the
        // job is marked detached, then, in the same synchronous step, the adapter arms its wake
        // and the blocking handler is released.
        const convert = adapter !== undefined && gate !== undefined && !stays && registry.get(job.id)?.status === "running"
        let detachedJob: Awaited<ReturnType<ToolJobRegistry["markDetached"]>>
        if (convert) {
          const marking = registry.markDetached(job.id)
          convertWait(adapter, job.id)
          detachedJob = await marking
          if (!detachedJob) throw new Error(`${name}: the tool job could not be detached`)
        } else {
          detachedJob = stays ? undefined : await registry.markDetached(job.id)
        }
        if (!detachedJob) {
          // The cap is reached, or the registry could not take the job over: stay synchronous. A call
          // kept synchronous by the cap no longer follows the request abort (the handler's signal was
          // detached from it at the timer), like a call that never ran in the detach context.
          if (!capped) requestSignal?.addEventListener("abort", onRequestAbort, { once: true })
          try {
            const out = await promise
            return capped ? withJobCapNote(out) : out
          } finally {
            requestSignal?.removeEventListener("abort", onRequestAbort)
            registry.drop(job.id)
          }
        }
        const detached: DetachedResult = {
          detached: true,
          jobId: job.id,
          tool: name,
          startedAt: job.startedAt,
          hint: DETACHED_HINT,
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(detached) }] }
      }
    }
  }

  const proxy = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool") {
        return (name: string, ...rest: unknown[]): unknown => {
          noteRegistration(name)
          const last = rest.length - 1
          const handler = rest[last]
          let args = rest
          if (typeof handler === "function") {
            const p = prepareTool(rest, opts.injectsArgument(name))
            args = p.rest
            args[last + (p.rest.length - rest.length)] = wrapHandler(name, handler as Handler, p)
          }
          return Reflect.apply(target.tool, target, [name, ...args])
        }
      }
      if (prop === "registerTool") {
        return (name: string, config: unknown, handler: unknown, ...more: unknown[]): unknown => {
          noteRegistration(name)
          let cfg = config
          let cb = handler
          if (typeof handler === "function") {
            const p = prepareRegister(config, opts.injectsArgument(name), opts.wrapsUiTool?.(name) ?? false)
            cfg = p.config
            if (!p.bypass) cb = wrapHandler(name, handler as Handler, p)
          }
          return Reflect.apply(target.registerTool, target, [name, cfg, cb, ...more])
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  installed.add(server)
  installed.add(proxy)
  return proxy
}
