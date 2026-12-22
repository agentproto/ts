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
 * declares an `outputSchema` or a UI resource (`_meta.ui`) is never wrapped.
 * The rest of the floor (no caller, tool-job tools, approval resolution,
 * agent tasks, input-required, job cap) lives in the resolver.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { runWithDetachMode } from "./detach-context.js"
import { currentTurnTaskReservation } from "../lifecycle/turn-task-context.js"
import {
  DETACHED_HINT,
  DETACH_META_KEY,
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
  /** Fresh read of the config layers, per call (hot, like `tools.modes`). A
   *  throw is treated as "no settings". */
  loadSettings?: (tool: string) => Promise<ToolDetachSettings | undefined> | ToolDetachSettings | undefined
  /** Scrubs secrets before the arguments are stored on the job. Default: drops
   *  nothing, so a caller that stores arguments must pass one. */
  redactArgs?: (tool: string, args: Record<string, unknown>) => Record<string, unknown>
  /** The target a call really addresses, for the config layer (`<alias>/<tool>`, `app:<id>/<tool>`). */
  configTargetOf?: (tool: string, args: Record<string, unknown>) => string | undefined
  /** Short label for the waiting-on views. Default: the tool name. */
  labelOf?: (tool: string, args: Record<string, unknown>) => string | undefined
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
  /** The tool declares an outputSchema or a UI resource: pass it through. */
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
): { config: unknown; hadSchema: boolean; sdkArgs: boolean; injected: boolean; bypass: boolean } {
  if (!isRecord(config)) return { config, hadSchema: false, sdkArgs: false, injected: false, bypass: false }
  const meta = config._meta
  const hasUi = isRecord(meta) && "ui" in meta
  if (config.outputSchema !== undefined || hasUi) {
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

export function withToolDetach(server: McpServer, opts: ToolDetachOptions): McpServer {
  if (installed.has(server)) return server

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
        settings = await opts.loadSettings?.(name)
      } catch {
        settings = undefined
      }
      const meta = metaMode(extra?._meta)
      const resolution = opts.resolve({
        targetId,
        tool: name,
        ...(opts.configTargetOf?.(name, args) ? { configTargetId: opts.configTargetOf(name, args)! } : {}),
        callerSessionId: opts.callerSessionId,
        ...(callArg ? { callArg } : {}),
        ...(meta !== undefined ? { meta } : {}),
        ...(settings?.session ? { session: settings.session } : {}),
        ...(settings?.config ? { config: settings.config } : {}),
        ...(settings?.hostDefault ? { hostDefault: settings.hostDefault } : {}),
        answeredAsTask: currentTurnTaskReservation() !== undefined,
        openJobCount: opts.registry.openCount(opts.callerSessionId),
      })
      if (resolution.mode === "never") return invoke(extra)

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

      const { job, promise } = registry.start({
        callerSessionId: opts.callerSessionId,
        tool: name,
        targetId,
        args: opts.redactArgs ? opts.redactArgs(name, args) : args,
        ...(opts.labelOf?.(name, args) ? { label: opts.labelOf(name, args)! } : {}),
        run: signal => {
          if (signal.aborted) handlerCtl.abort(signal.reason)
          else signal.addEventListener("abort", () => handlerCtl.abort(signal.reason), { once: true })
          return Promise.resolve(runWithDetachMode({ mode: resolution.mode, signal: handlerCtl.signal }, () => invoke(handlerExtra)))
        },
      })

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
      const detachedJob = await registry.markDetached(job.id)
      if (!detachedJob) {
        // The registry could not take the job over: stay synchronous.
        requestSignal?.addEventListener("abort", onRequestAbort, { once: true })
        try {
          return await promise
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

  const proxy = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool") {
        return (name: string, ...rest: unknown[]): unknown => {
          const last = rest.length - 1
          const handler = rest[last]
          let args = rest
          if (typeof handler === "function") {
            const p = prepareTool(rest, opts.injectsArgument(name))
            args = p.rest
            args[last + (p.rest.length - rest.length)] = wrapHandler(name, handler as Handler, p)
          }
          return (target.tool as unknown as (n: string, ...r: unknown[]) => unknown).call(target, name, ...args)
        }
      }
      if (prop === "registerTool") {
        return (name: string, config: unknown, handler: unknown, ...more: unknown[]): unknown => {
          let cfg = config
          let cb = handler
          if (typeof handler === "function") {
            const p = prepareRegister(config, opts.injectsArgument(name))
            cfg = p.config
            if (!p.bypass) cb = wrapHandler(name, handler as Handler, p)
          }
          return (target.registerTool as unknown as (...r: unknown[]) => unknown).call(target, name, cfg, cb, ...more)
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
