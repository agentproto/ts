import { AsyncLocalStorage } from "node:async_hooks"
import {
  Client,
  StreamableHTTPClientTransport,
  isInputRequiredResult,
  withInputRequired,
  type CallToolResult,
  type StandardSchemaV1,
} from "@modelcontextprotocol/client"
import { createOnePostFetch, OnePostError, type OnePostGuard } from "./one-post.js"

export type DriveShareRole = "reader" | "commenter" | "writer"

export interface DriveShareArgs {
  readonly fileId: string
  readonly emailAddress: string
  readonly role: DriveShareRole
  readonly expirationTime?: string
}

export interface DriveRoundReply {
  readonly kind: "input-required" | "complete"
  readonly result: unknown
}

export type DriveCallOutcome =
  | DriveRoundReply
  | { readonly kind: "not-sent"; readonly code: string }
  | { readonly kind: "unknown"; readonly code: string }
  /** The service answered with a `requestState` that is not a string. */
  | { readonly kind: "unusable-state" }
  /** An HTTP status that proves the service refused the call: nothing was done. */
  | { readonly kind: "refused"; readonly status: number }

export interface DriveRoundOptions {
  readonly signal: AbortSignal
  readonly deadline: number
  readonly beforePost: () => void
}

export interface DriveContinuationResponse {
  readonly requestState?: string
  readonly inputResponses: {
    readonly approval_choice: {
      readonly action: "accept"
      readonly content: { readonly approval_choice: "ALLOW_ONCE" }
    }
  }
}

export interface DriveModernClient {
  connect(signal: AbortSignal): Promise<void>
  listTools(signal: AbortSignal): Promise<readonly unknown[]>
  start(args: DriveShareArgs, opts: DriveRoundOptions): Promise<DriveCallOutcome>
  resume(
    args: DriveShareArgs,
    response: DriveContinuationResponse,
    opts: DriveRoundOptions,
  ): Promise<DriveCallOutcome>
  close(): Promise<void>
}

export interface DriveModernClientOptions {
  url: string
  /** Base fetch used for the actual HTTP call (injectable for tests). */
  baseFetch?: typeof fetch
  /** Prepares auth headers for a single attempt. Called before engagement. */
  prepareHeaders: () => Promise<Record<string, string>>
  /** Max response bytes per attempt. */
  maxBytes?: number
}

const PINNED_PROTOCOL = "2026-07-28"
/** Answers given before a call is carried out. Anything else after the POST leaves the outcome open. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 429])
const MAX_DEFAULT_BYTES = 2 * 1024 * 1024

/** Per-round state: the guard this round's single POST goes through, plus its auth headers. */
interface DriveAttempt {
  readonly guard: OnePostGuard
  /** Filled once prepareHeaders() resolved, before any POST can leave. */
  headers: Record<string, string>
  /** Set while the response is read, before the SDK sees it. */
  unusableState?: boolean
}

/**
 * Rounds on one client keep their own guard and headers, so two concurrent
 * calls cannot clobber each other's attempt. The transport's fetch delegate runs
 * inside the round that issued the request, so it reads the state from the async
 * context rather than from a field shared by the whole client.
 */
const attemptStorage = new AsyncLocalStorage<DriveAttempt>()

/** Minimal Standard Schema v1 passthrough used on the explicit-schema path. */
const passthroughSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "agentproto",
    validate(value: unknown): { value: unknown } {
      return { value }
    },
  },
} satisfies StandardSchemaV1

function cloneArgs(args: DriveShareArgs): Record<string, unknown> {
  // Preserve insertion order explicitly.
  const out: Record<string, unknown> = {
    fileId: args.fileId,
    emailAddress: args.emailAddress,
    role: args.role,
  }
  if (args.expirationTime !== undefined) out.expirationTime = args.expirationTime
  return out
}

function carriesNonStringState(json: string): boolean {
  try {
    const result = (JSON.parse(json) as { result?: Record<string, unknown> } | null)?.result
    return result?.resultType === "input_required" && "requestState" in result && typeof result.requestState !== "string"
  } catch {
    return false
  }
}

/**
 * The SDK drops a `requestState` that is not a string, and the question would then
 * pass for one without state. The wire is read here, chunk by chunk, before the
 * SDK parses it.
 */
function watchRequestState(response: Response, attempt: DriveAttempt): Response {
  if (!response.body) return response
  const sse = (response.headers.get("content-type") ?? "").includes("text/event-stream")
  const decoder = new TextDecoder()
  let text = ""
  const inspect = () => {
    const documents = sse
      ? text.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5)).join("\n"))
      : [text]
    if (documents.some(carriesNonStringState)) attempt.unusableState = true
  }
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      text += decoder.decode(chunk, { stream: true })
      inspect()
      controller.enqueue(chunk)
    },
  }))
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function localCode(err: unknown): string {
  const msg = messageOf(err)
  if (/timeout|deadline/i.test(msg)) return "deadline_exceeded"
  if (/abort/i.test(msg)) return "aborted"
  return "client_error"
}

export function createDriveModernClient(opts: DriveModernClientOptions): DriveModernClient {
  const baseFetch = opts.baseFetch ?? fetch

  const delegatingFetch: typeof fetch = async (input, init) => {
    const attempt = attemptStorage.getStore()
    if (!attempt) {
      throw new OnePostError({ kind: "not-sent", code: "no_active_attempt" }, "no active attempt")
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    for (const [k, v] of Object.entries(attempt.headers)) headers.set(k, v)
    return watchRequestState(await attempt.guard.fetch(input, { ...init, headers }), attempt)
  }

  const transport = new StreamableHTTPClientTransport(new URL(opts.url), {
    fetch: delegatingFetch,
  })

  const client = new Client(
    { name: "agentproto-drive-modern", version: "0.0.0" },
    {
      // Pin the modern revision with no fallback.
      versionNegotiation: { mode: { pin: PINNED_PROTOCOL } },
      // Declare elicitation.form explicitly (share_file confirmation).
      capabilities: { elicitation: { form: {} } },
      // The daemon decides; never auto-fulfill MRTR.
      inputRequired: { autoFulfill: false },
    },
  )

  async function runAttempt<T>(
    signal: AbortSignal,
    deadline: number,
    beforePost: () => void,
    fn: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; outcome: Extract<DriveCallOutcome, { kind: "not-sent" | "unknown" | "unusable-state" | "refused" }> }> {
    const guard = createOnePostFetch({
      baseFetch,
      beforePost,
      signal,
      deadline,
      maxBytes: opts.maxBytes ?? MAX_DEFAULT_BYTES,
    })
    const attempt: DriveAttempt = { guard, headers: {} }
    const refusal = () =>
      guard.status !== undefined && REFUSAL_STATUSES.has(guard.status)
        ? { ok: false as const, outcome: { kind: "refused" as const, status: guard.status } }
        : undefined
    try {
      // Prepare auth before engagement.
      if (signal.aborted) {
        return { ok: false, outcome: { kind: "not-sent", code: "aborted_before_post" } }
      }
      if (Date.now() >= deadline) {
        return { ok: false, outcome: { kind: "not-sent", code: "deadline_before_post" } }
      }
      attempt.headers = await opts.prepareHeaders()
      if (signal.aborted) {
        return { ok: false, outcome: { kind: "not-sent", code: "aborted_before_post" } }
      }
      if (Date.now() >= deadline) {
        return { ok: false, outcome: { kind: "not-sent", code: "deadline_before_post" } }
      }
      const value = await attemptStorage.run(attempt, fn)
      const refused = refusal()
      if (refused) return refused
      if (attempt.unusableState) return { ok: false, outcome: { kind: "unusable-state" } }
      return { ok: true, value }
    } catch (err) {
      const refused = refusal()
      if (refused) return refused
      if (attempt.unusableState) return { ok: false, outcome: { kind: "unusable-state" } }
      if (err instanceof OnePostError) {
        // Route the outcome through the guard's own engagement rule: a failure
        // raised after the POST was engaged is never "not-sent".
        return { ok: false, outcome: guard.classify(err.outcome) }
      }
      const failure = guard.failure()
      if (failure) return { ok: false, outcome: failure }
      if (guard.engaged) {
        return { ok: false, outcome: { kind: "unknown", code: "error_after_engagement" } }
      }
      // Certain error before engagement (e.g. bad discovery shape surfaced by SDK).
      return { ok: false, outcome: { kind: "not-sent", code: localCode(err) } }
    }
  }

  function assertModern(): void {
    // This runs after client.connect() engaged the single discovery POST, so a
    // failure here is "unknown": the request may have left.
    //
    // Defense in depth over the pin: pin mode already makes the SDK refuse a
    // server that does not offer PINNED_PROTOCOL. The pinned SDK's DiscoverResult
    // exposes the revisions the server announced in `supportedVersions` — it has
    // no negotiated `protocolVersion` field — so that is what we check.
    const discover = client.getDiscoverResult()
    if (!discover) {
      throw new OnePostError(
        { kind: "unknown", code: "missing_discover_result" },
        "no discover result on a pinned modern connection",
      )
    }
    if (!discover.supportedVersions.includes(PINNED_PROTOCOL)) {
      throw new OnePostError(
        { kind: "unknown", code: "unexpected_protocol_version" },
        `server does not announce ${PINNED_PROTOCOL} (announced: ${discover.supportedVersions.join(", ")})`,
      )
    }
  }

  async function callShare(
    args: DriveShareArgs,
    opts2: DriveRoundOptions,
    continuation?: DriveContinuationResponse,
  ): Promise<DriveCallOutcome> {
    const params: Record<string, unknown> = {
      name: "share_file",
      arguments: cloneArgs(args),
    }
    if (continuation) {
      params.inputResponses = continuation.inputResponses
      if (continuation.requestState !== undefined) {
        params.requestState = continuation.requestState
      }
    }

    const r = await runAttempt(opts2.signal, opts2.deadline, opts2.beforePost, async () => {
      // Explicit-schema path with withInputRequired() + allowInputRequired.
      const result = await client.request(
        { method: "tools/call", params },
        withInputRequired(passthroughSchema),
        { allowInputRequired: true, signal: opts2.signal },
      )
      return result
    })

    if (!r.ok) return r.outcome

    const value = r.value
    if (isInputRequiredResult(value)) {
      return { kind: "input-required", result: value }
    }
    // Complete tool result.
    return { kind: "complete", result: value as CallToolResult }
  }

  return {
    async connect(signal: AbortSignal): Promise<void> {
      // One POST for discovery/negotiation.
      const guard = createOnePostFetch({
        baseFetch,
        beforePost: () => {},
        signal,
        deadline: Date.now() + 30_000,
        maxBytes: opts.maxBytes ?? MAX_DEFAULT_BYTES,
      })
      const attempt: DriveAttempt = { guard, headers: {} }
      try {
        if (signal.aborted) throw new OnePostError({ kind: "not-sent", code: "aborted_before_post" }, "aborted")
        attempt.headers = await opts.prepareHeaders()
        await attemptStorage.run(attempt, () => client.connect(transport))
        // Confirm modern era observed.
        assertModern()
      } catch (err) {
        // Safety contract: once the discovery POST was engaged the outcome is at
        // worst "unknown". The guard decides that, not the error's own kind —
        // assertModern() below runs after client.connect() sent the request.
        if (err instanceof OnePostError) {
          throw new OnePostError(guard.classify(err.outcome), err.message)
        }
        const failure = guard.failure()
        if (failure) throw new OnePostError(failure, failure.code)
        if (guard.engaged) throw new OnePostError({ kind: "unknown", code: "error_after_engagement" }, messageOf(err))
        throw new OnePostError({ kind: "not-sent", code: localCode(err) }, messageOf(err))
      }
    },

    async listTools(signal: AbortSignal): Promise<readonly unknown[]> {
      const r = await runAttempt(signal, Date.now() + 30_000, () => {}, async () => {
        const res = await client.listTools(undefined, { signal })
        return res.tools as unknown[]
      })
      if (!r.ok) {
        const outcome = r.outcome.kind === "unusable-state" || r.outcome.kind === "refused" ? { kind: "unknown" as const, code: r.outcome.kind } : r.outcome
        throw new OnePostError(outcome, outcome.code)
      }
      return r.value
    },

    async start(args: DriveShareArgs, round: DriveRoundOptions): Promise<DriveCallOutcome> {
      return callShare(args, round)
    },

    async resume(args: DriveShareArgs, response: DriveContinuationResponse, round: DriveRoundOptions): Promise<DriveCallOutcome> {
      return callShare(args, round, response)
    },

    async close(): Promise<void> {
      try {
        await client.close()
      } catch {
        // ignore close errors (transport DELETE may be blocked by guard)
      }
      try {
        await transport.close()
      } catch {
        // ignore
      }
    },
  }
}
