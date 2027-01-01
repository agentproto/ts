/**
 * Bounded, single-POST fetch guard for one business attempt.
 *
 * Each attempt (connect/discover, tools/list, start, resume) gets its own guard.
 * The guard allows at most one POST to be engaged. Any further POST attempt by
 * the SDK is rejected locally. `initialize` is always refused.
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

export interface OnePostGuard {
  fetch: typeof fetch
  /** True once the underlying fetch was invoked. */
  readonly engaged: boolean
  /** The terminal classification when the guard itself stopped the attempt. */
  failure(): { kind: "not-sent" | "unknown"; code: string } | undefined
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024

export class OnePostError extends Error {
  constructor(
    readonly outcome: { kind: "not-sent" | "unknown"; code: string },
    message: string,
  ) {
    super(message)
    this.name = "OnePostError"
  }
}

function isInitializeBody(body: unknown): boolean {
  if (typeof body !== "string") return false
  try {
    const parsed = JSON.parse(body) as unknown
    return containsInitialize(parsed)
  } catch {
    // If it looks like initialize but isn't parseable, be conservative.
    return body.includes('"initialize"')
  }
}

function containsInitialize(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsInitialize)
  if (!value || typeof value !== "object") return false
  const rec = value as Record<string, unknown>
  if (rec.method === "initialize") return true
  return false
}

function abortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason.message
  if (typeof reason === "string") return reason
  return "aborted"
}

export function createOnePostFetch(opts: OnePostOptions): OnePostGuard {
  let engaged = false
  let terminal: { kind: "not-sent" | "unknown"; code: string } | undefined
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES

  const guarded: typeof fetch = async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const body = init?.body ?? null

    // Refuse initialize on this adapter regardless of method.
    if (isInitializeBody(body)) {
      terminal = { kind: "not-sent", code: "legacy_initialize_refused" }
      throw new OnePostError(terminal, "legacy initialize is not allowed on this adapter")
    }

    // Only one POST business request per attempt.
    if (method === "POST") {
      if (engaged) {
        terminal = engaged
          ? { kind: "unknown", code: "extra_post_after_engagement" }
          : { kind: "not-sent", code: "extra_post" }
        // If a POST was already engaged, a second POST is unsafe.
        throw new OnePostError(
          { kind: "unknown", code: "extra_post_after_engagement" },
          "a second POST was attempted for this attempt",
        )
      }

      // Last-moment checks before engagement.
      if (opts.signal.aborted) {
        terminal = { kind: "not-sent", code: "aborted_before_post" }
        throw new OnePostError(terminal, `attempt aborted before POST: ${abortReason(opts.signal)}`)
      }
      if (Date.now() >= opts.deadline) {
        terminal = { kind: "not-sent", code: "deadline_before_post" }
        throw new OnePostError(terminal, "deadline exceeded before POST")
      }

      // Engagement point: beforePost() then underlying fetch(), no await between.
      opts.beforePost()
      engaged = true

      const remaining = opts.deadline - Date.now()
      if (remaining <= 0) {
        terminal = { kind: "not-sent", code: "deadline_before_post" }
        throw new OnePostError(terminal, "deadline exceeded before POST")
      }
      const timeout = new AbortController()
      const onAbort = () => timeout.abort(opts.signal.reason)
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener("abort", onAbort, { once: true })
      const timer = setTimeout(() => timeout.abort(new Error("deadline exceeded")), remaining)

      try {
        const res = await opts.baseFetch(input, {
          ...init,
          method: "POST",
          redirect: "error",
          signal: timeout.signal,
        })
        return boundResponse(res, maxBytes, timeout.signal)
      } catch (err) {
        if (err instanceof OnePostError) throw err
        // After engagement, any transport/read/redirect error is unknown.
        terminal = { kind: "unknown", code: classifyEngagedError(err) }
        throw new OnePostError(terminal, `POST failed after engagement: ${messageOf(err)}`)
      } finally {
        clearTimeout(timer)
        opts.signal.removeEventListener("abort", onAbort)
      }
    }

    // Allow DELETE so transport.close() is clean; it is not a business POST.
    if (method === "DELETE") {
      return new Response(null, { status: 202 })
    }

    // Non-POST: block to prevent silent side channels. The adapter only needs POST.
    terminal = { kind: "not-sent", code: `method_${method.toLowerCase()}_blocked` }
    throw new OnePostError(terminal, `${method} ${url} is not allowed on this adapter`)
  }

  return {
    fetch: guarded,
    get engaged() {
      return engaged
    },
    failure() {
      return terminal
    },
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

function boundResponse(response: Response, maxBytes: number, signal: AbortSignal): Response {
  const body = response.body
  if (!body) return response
  const reader = body.getReader()
  let read = 0
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal.aborted) {
        reader.cancel().catch(() => undefined)
        controller.error(signal.reason ?? new Error("aborted"))
        return
      }
      let chunk: { done: boolean; value?: Uint8Array }
      try {
        chunk = await reader.read()
      } catch (err) {
        controller.error(err)
        return
      }
      if (chunk.done || !chunk.value) {
        controller.close()
        return
      }
      const value = chunk.value
      read += value.byteLength
      if (read > maxBytes) {
        reader.cancel().catch(() => undefined)
        controller.error(new Error(`response exceeded ${maxBytes} bytes`))
        return
      }
      controller.enqueue(value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}
