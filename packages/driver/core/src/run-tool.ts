import type { AppToolDataBindings } from "./types.js"
import {
  ToolError,
  validateContext,
  validateInput,
  validateOutput,
  type ToolContext,
  type ToolHandle,
} from "@agentproto/tool"
import { resolveDriver, type DriverAvailability } from "./resolver.js"
import type {
  ImplementsEntry,
  MappingValue,
  DriverContext,
  DriverHandle,
  ResolverContext,
} from "./types.js"

/**
 * End-to-end dispatch of a TOOL contract through the AIP-30 resolver.
 *
 *  1. Resolve a provider via the 6-phase resolver.
 *  2. Validate input + context against the contract's schemas (host's job, not provider's).
 *  3. Apply mapping + schema-narrowing (refuse calls using dropped inputs).
 *  4. Build per-call DriverContext (resolved secrets, signal).
 *  5. Invoke `provider.execute[tool.id]({ input, context, driverCtx, signal })`.
 *  6. Validate output against contract's outputSchema.
 *  7. Return the typed result.
 *
 * Errors throw {@link ToolError}; consumers wrap into the standard
 * `ToolResult<T>` envelope at the boundary.
 */
export async function runTool<TInput, TOutput, TContext extends ToolContext>(args: {
  tool: ToolHandle<TInput, TOutput, TContext>
  candidates: readonly DriverHandle[]
  input: unknown
  context?: unknown
  resolverContext?: ResolverContext
  availability?: Map<string, DriverAvailability>
  /** Resolved secrets to inject into DriverContext. */
  secrets?: Record<string, string>
  /**
   * Non-secret environment the host hands the driver (for example the
   * installed app's data dir). A CLI driver delivers an entry only when it
   * lists the name in `sandbox.env.pass`; it is never a `${secrets.*}` source.
   */
  hostEnv?: Record<string, string>
  /** Storage bindings granted to this dispatch by host policy. */
  appDataBindings?: AppToolDataBindings
  /** Caller-set abort signal. Must be honoured. */
  signal?: AbortSignal
  /**
   * Host's ceiling for this call, in ms, ahead of what the contract and the driver
   * declare. A host uses it to raise the bound of a call it knows is long, e.g. one
   * that may detach into a background job.
   */
  timeoutMs?: number
}): Promise<TOutput> {
  const { tool, candidates, input, context = {} } = args
  const resolverContext = args.resolverContext ?? {}
  const signal = args.signal ?? new AbortController().signal

  // 1. Resolve.
  const inputKeys = isPlainObject(input) ? Object.keys(input) : []
  const resolution = resolveDriver({
    tool,
    candidates,
    context: resolverContext,
    inputKeys,
    availability: args.availability,
  })
  if (!resolution.ok) {
    throw new ToolError({
      code: resolution.error.code,
      message: resolution.error.message,
      cause: resolution.error.rejected,
    })
  }
  const { provider, implementsEntry } = resolution

  // 2. Validate input + context.
  const inputValidation = validateInput(tool, input)
  if (!inputValidation.ok) {
    throw new ToolError(inputValidation.error)
  }
  const contextValidation = validateContext(tool, context)
  if (!contextValidation.ok) {
    throw new ToolError(contextValidation.error)
  }

  // 3. Apply mapping. Schema-narrowing was already enforced in resolver
  //    Phase 1; mapping is the rename/transform pass.
  const mapped = applyMapping(inputValidation.value, implementsEntry.mapping)

  // 4. Build DriverContext.
  const driverCtx: DriverContext = {
    secrets: args.secrets ?? {},
    ...(args.hostEnv !== undefined ? { hostEnv: args.hostEnv } : {}),
    ...(args.appDataBindings !== undefined ? { appDataBindings: args.appDataBindings } : {}),
    authState: "authed",
    providerId: provider.id,
    driverKind: provider.kind,
    implementsEntry,
  }

  // 5. Invoke.
  const executeFn = provider.execute[tool.id]
  if (!executeFn) {
    throw new ToolError({
      code: "execute_binding_mismatch",
      message: `provider '${provider.id}' has no execute['${tool.id}'] body`,
    })
  }
  // A ceiling applies only when somebody declares one — the contract, the
  // implementation, the driver, or the host for this call. Nobody declaring one is not
  // a silent 30 s: a call that legitimately runs long (a search, a download, a card
  // waiting on a person) must not be cut by a default nobody asked for, and providers
  // that own a stop of their own (a CLI driver, 60 s) still apply theirs.
  const declared = [tool.timeoutMs, implementsEntry.timeoutOverrideMs, provider.timeoutOverrideMs]
    .filter((ms): ms is number => typeof ms === "number")
  const timeoutMs = args.timeoutMs ?? (declared.length > 0 ? Math.min(...declared) : undefined)
  const rawOutput =
    timeoutMs === undefined
      ? await executeFn({
          input: mapped,
          context: contextValidation.value,
          driverCtx,
          signal,
        })
      : await runWithTimeout({ toolId: tool.id, timeoutMs, parentSignal: signal }, async sig =>
          executeFn({
            input: mapped,
            context: contextValidation.value,
            driverCtx,
            signal: sig,
            deadlineMs: timeoutMs,
          })
        )

  // 6. Validate output. Throws ToolError on mismatch.
  return validateOutput(tool, rawOutput)
}

/**
 * Apply the implements entry's `mapping` to the input shape. v1
 * supports identity rename (`prompt: prompt`), key rename
 * (`style: artistic_style`), and `{ from, transform }` (the runtime
 * looks up `transform` on the provider's transformer registry — out
 * of scope for v1; we pass through the original value).
 *
 * When `mapping` is omitted, the input is returned verbatim.
 */
export function applyMapping(
  input: unknown,
  mapping: Record<string, MappingValue> | undefined
): unknown {
  if (!mapping || !isPlainObject(input)) return input
  const out: Record<string, unknown> = {}
  // 1) Pass through unmapped keys verbatim.
  const mappedSrcKeys = new Set<string>()
  for (const [destKey, value] of Object.entries(mapping)) {
    if (typeof value === "string") mappedSrcKeys.add(value)
    else mappedSrcKeys.add(value.from)
  }
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!mappedSrcKeys.has(k)) {
      out[k] = v
    }
  }
  // 2) Apply mapping.
  const inputObj = input as Record<string, unknown>
  for (const [destKey, value] of Object.entries(mapping)) {
    if (typeof value === "string") {
      // Identity / rename: out[destKey] = input[value]
      const srcKey = value
      if (srcKey in inputObj) out[destKey] = inputObj[srcKey]
    } else {
      // { from, transform } — v1 passes through; transformers reserved
      // for the kind-specific runtime to override (each runtime can
      // expose a transformer registry the entry's `metadata` keys into).
      if (value.from in inputObj) out[destKey] = inputObj[value.from]
    }
  }
  return out
}

/** How long a provider gets, after its signal was aborted at the deadline, to answer
 *  with its own stop of the work — a CLI driver stops the process tree and reports the
 *  timeout with the child's last words, which is the answer the caller should see.
 *  Past that grace the generic error below is the answer, so a provider that never
 *  looks at its signal cannot hold the caller past the ceiling.
 *
 *  It sits above a CLI driver's own worst case — SIGTERM at the deadline, SIGKILL for a
 *  child that traps it at +2 s, then its drain ceiling, so a report by +4 s — or the
 *  generic error would win the race against the descriptive one for exactly those
 *  children. */
const DEADLINE_STOP_GRACE_MS = 5_000

/**
 * Run one dispatch under the call's ceiling. The ceiling is enforced here, not only
 * on the provider's word: an abort is advisory (nothing forces a provider to look at
 * its signal), so the caller's wait is bounded by a race that ends with an error
 * naming the tool and saying the call timed out (AIP-53 "Call timeout", §3).
 *
 * The timers stay ref'd on purpose: the caller is awaiting this, so the ceiling must
 * still fire on a process that holds no other handle — an unref'd one would let it
 * exit instead of surfacing the timeout.
 */
async function runWithTimeout<T>(
  args: { toolId: string; timeoutMs: number; parentSignal: AbortSignal },
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const { toolId, timeoutMs, parentSignal } = args
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(parentSignal.reason)
  if (parentSignal.aborted) controller.abort(parentSignal.reason)
  else parentSignal.addEventListener("abort", onParentAbort, { once: true })

  const timeoutError = (): ToolError =>
    new ToolError({ code: "timeout", message: `tool '${toolId}' timed out after ${timeoutMs} ms.` })

  // Dispatched SYNCHRONOUSLY, not through a microtask hop: a provider subscribes to its
  // aborts before its first await, and a caller that aborts right after starting the
  // call must find it listening. Deferring the dispatch would hand it a signal that is
  // already aborted, which it can no longer observe, and the call would never settle.
  let work: Promise<T>
  try {
    work = Promise.resolve(fn(controller.signal))
  } catch (err) {
    work = Promise.reject(err)
  }
  // The race below may settle before `work` does; its later rejection is still
  // handled, so it never surfaces as an unhandled one.
  work.catch(() => {})

  let timer: ReturnType<typeof setTimeout> | undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError())
      // The provider's own stop, when it has one, is the better answer — give it the
      // grace, and drop the timer the moment it speaks so nothing outlives the call.
      const settled = work.then(() => undefined, () => undefined)
      void settled.then(() => clearTimeout(graceTimer))
      graceTimer = setTimeout(() => reject(timeoutError()), DEADLINE_STOP_GRACE_MS)
    }, timeoutMs)
  })

  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
    clearTimeout(graceTimer)
    parentSignal.removeEventListener("abort", onParentAbort)
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

export type { ImplementsEntry, DriverContext, DriverHandle, ResolverContext }
