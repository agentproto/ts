/**
 * Bounded, single-POST fetch guard for one business attempt.
 *
 * Each attempt (connect/discover, tools/list, start, resume) gets its own guard.
 * The guard allows at most one POST to be engaged. Any further POST attempt by
 * the SDK is rejected locally. `initialize` is always refused, and so is any
 * payload the guard cannot read as a JSON string (a Request object, a stream, a
 * non-string body): uninspectable means refused, never sent.
 *
 * Safety contract: before the engagement point a refusal is "not-sent"; from the
 * engagement point on, every outcome is "unknown" at worst, because the request
 * may have left.
 */

export interface OnePostOptions {
  baseFetch: typeof fetch
  /** Called synchronously right before the underlying business fetch is invoked. */
  beforePost: () => void
  signal: AbortSignal
  /** Epoch ms deadline for the whole attempt. */
  deadline: number
  /** Maximum response bytes to read. */
  maxBytes?: number
}

export type OnePostOutcome =
  | { readonly kind: "not-sent"; readonly code: string }
  | { readonly kind: "unknown"; readonly code: string }

export interface OnePostGuard {
  fetch: typeof fetch
  /** True once the underlying fetch was invoked. */
  readonly engaged: boolean
  /** The HTTP status of the answer to the POST, once one arrived. */
  readonly status: number | undefined
  /** The terminal classification when the guard itself stopped the attempt. */
  failure(): OnePostOutcome | undefined
  /**
   * Safety contract: an outcome produced after the single POST was engaged may
   * never claim "not-sent" — the request may have left. Such an outcome is
   * widened to "unknown"; every other outcome is returned unchanged.
   */
  classify(outcome: OnePostOutcome): OnePostOutcome
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024

export class OnePostError extends Error {
  constructor(
    readonly outcome: OnePostOutcome,
    message: string,
  ) {
    super(message)
    this.name = "OnePostError"
  }
}

function isInitializeBody(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as unknown
    return containsInitialize(parsed)
  } catch {
    // If it looks like initialize but isn't parseable, be conservative.
    return body.includes('"initialize"')
  }
}

type FetchInput = Parameters<typeof fetch>[0]
type FetchInit = Parameters<typeof fetch>[1]

function containsInitialize(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsInitialize)
  if (!value || typeof value !== "object") return false
  const rec = value as Record<string, unknown>
  if (rec.method === "initialize") return true
  return false
}

/**
 * Reads the payload the way the guard can actually see it: as a JSON string.
 * The transport this adapter drives only posts JSON strings, and a Request
 * object or any other body shape cannot be read synchronously here — an
 * `initialize` could ride in it unseen, so it is refused instead of sent.
 */
function inspectPayload(
  input: FetchInput,
  init: FetchInit,
): { kind: "inspected"; isInitialize: boolean } | { kind: "refused"; code: string } {
  if (input instanceof Request) return { kind: "refused", code: "request_object_refused" }
  const body = init?.body
  if (body === undefined || body === null) return { kind: "inspected", isInitialize: false }
  if (typeof body !== "string") return { kind: "refused", code: "uninspectable_body" }
  return { kind: "inspected", isInitialize: isInitializeBody(body) }
}

function abortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason.message
  if (typeof reason === "string") return reason
  return "aborted"
}

export function createOnePostFetch(opts: OnePostOptions): OnePostGuard {
  let engaged = false
  let status: number | undefined
  let terminal: OnePostOutcome | undefined
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES

  const classify = (outcome: OnePostOutcome): OnePostOutcome =>
    engaged && outcome.kind === "not-sent" ? { kind: "unknown", code: outcome.code } : outcome

  const setTerminal = (outcome: OnePostOutcome): OnePostOutcome => {
    const classified = classify(outcome)
    terminal = classified
    return classified
  }

  const guarded: typeof fetch = async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url

    // Refuse a payload that cannot be read as a JSON string, then `initialize` on
    // this adapter regardless of method.
    const payload = inspectPayload(input, init)
    if (payload.kind === "refused") {
      throw new OnePostError(
        setTerminal({ kind: "not-sent", code: payload.code }),
        `${payload.code}: refusing to send a payload this guard cannot inspect`,
      )
    }
    if (payload.isInitialize) {
      throw new OnePostError(
        setTerminal({ kind: "not-sent", code: "legacy_initialize_refused" }),
        "legacy initialize is not allowed on this adapter",
      )
    }

    // Only one POST business request per attempt.
    if (method === "POST") {
      if (engaged) {
        throw new OnePostError(
          setTerminal({ kind: "unknown", code: "extra_post_after_engagement" }),
          "a second POST was attempted for this attempt",
        )
      }

      // Last-moment checks before engagement.
      if (opts.signal.aborted) {
        throw new OnePostError(
          setTerminal({ kind: "not-sent", code: "aborted_before_post" }),
          `attempt aborted before POST: ${abortReason(opts.signal)}`,
        )
      }
      if (Date.now() >= opts.deadline) {
        throw new OnePostError(
          setTerminal({ kind: "not-sent", code: "deadline_before_post" }),
          "deadline exceeded before POST",
        )
      }

      // Engagement point: beforePost() then underlying fetch(), no await between.
      opts.beforePost()
      engaged = true

      const remaining = opts.deadline - Date.now()
      if (remaining <= 0) {
        // Past the engagement point, so the attempt is no longer "not-sent".
        throw new OnePostError(
          setTerminal({ kind: "unknown", code: "deadline_after_engagement" }),
          "deadline exceeded after the POST was engaged",
        )
      }
      const timeout = new AbortController()
      const onAbort = () => timeout.abort(opts.signal.reason)
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener("abort", onAbort, { once: true })
      const timer = setTimeout(() => timeout.abort(new Error("deadline exceeded")), remaining)
      if (timer.unref) timer.unref()
      // The deadline and the caller's abort must bound the response body too, not
      // just the header exchange: ownership of the timer and the listener moves to
      // the body stream, and is released when it closes, errors or is cancelled.
      let released = false
      const release = () => {
        if (released) return
        released = true
        clearTimeout(timer)
        opts.signal.removeEventListener("abort", onAbort)
      }

      try {
        const res = await opts.baseFetch(input, {
          ...init,
          method: "POST",
          redirect: "error",
          signal: timeout.signal,
        })
        status = res.status
        return boundResponse(res, maxBytes, timeout.signal, release)
      } catch (err) {
        release()
        if (err instanceof OnePostError) throw err
        // After engagement, any transport/read/redirect error is unknown.
        throw new OnePostError(
          setTerminal({ kind: "unknown", code: classifyEngagedError(err) }),
          `POST failed after engagement: ${messageOf(err)}`,
        )
      }
    }

    // Allow DELETE so transport.close() is clean; it is not a business POST.
    if (method === "DELETE") {
      return new Response(null, { status: 202 })
    }

    // Non-POST: block to prevent silent side channels. The adapter only needs POST.
    throw new OnePostError(
      setTerminal({ kind: "not-sent", code: `method_${method.toLowerCase()}_blocked` }),
      `${method} ${url} is not allowed on this adapter`,
    )
  }

  return {
    fetch: guarded,
    get engaged() {
      return engaged
    },
    get status() {
      return status
    },
    failure() {
      return terminal
    },
    classify,
  }
}

function classifyEngagedError(err: unknown): string {
  const msg = messageOf(err).toLowerCase()
  if (msg.includes("redirect")) return "redirect_after_engagement"
  if (msg.includes("abort") || msg.includes("deadline") || msg.includes("timeout")) return "aborted_after_engagement"
  return "network_error_after_engagement"
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function boundResponse(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  release: () => void,
): Response {
  const body = response.body
  if (!body) {
    release()
    return response
  }
  const reader = body.getReader()
  let read = 0
  let settled = false
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined

  const settle = () => {
    if (settled) return
    settled = true
    signal.removeEventListener("abort", onAbort)
    release()
  }

  const fail = (err: unknown) => {
    if (settled) return
    settle()
    reader.cancel(err).catch(() => undefined)
    controller?.error(err)
  }

  // A stalled body must still be bounded by the attempt deadline and the caller's
  // abort, so the abort terminal reaches the stream and not only the reader.
  const onAbort = () => fail(signal.reason ?? new Error("aborted"))

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    },
    async pull(c) {
      let chunk: { done: boolean; value?: Uint8Array }
      try {
        chunk = await reader.read()
      } catch (err) {
        fail(err)
        return
      }
      if (settled) return
      if (chunk.done || !chunk.value) {
        settle()
        c.close()
        return
      }
      const value = chunk.value
      read += value.byteLength
      if (read > maxBytes) {
        fail(new Error(`response exceeded ${maxBytes} bytes`))
        return
      }
      c.enqueue(value)
    },
    cancel(reason) {
      const cancelled = reader.cancel(reason)
      settle()
      return cancelled
    },
  })
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}
