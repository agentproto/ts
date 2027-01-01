import {
  Client,
  StreamableHTTPClientTransport,
  isInputRequiredResult,
  withInputRequired,
  type CallToolResult,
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
const MAX_DEFAULT_BYTES = 2 * 1024 * 1024

/** Minimal Standard Schema v1 passthrough used on the explicit-schema path. */
const passthroughSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "agentproto",
    validate(value: unknown) {
      return { value }
    },
  },
}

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
  let currentGuard: OnePostGuard | undefined
  let currentHeaders: Record<string, string> = {}

  const delegatingFetch: typeof fetch = async (input, init) => {
    const guard = currentGuard
    if (!guard) {
      throw new OnePostError({ kind: "not-sent", code: "no_active_attempt" }, "no active attempt")
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    for (const [k, v] of Object.entries(currentHeaders)) headers.set(k, v)
    return guard.fetch(input, { ...init, headers })
  }

  const transport = new StreamableHTTPClientTransport(new URL(opts.url), {
    fetch: delegatingFetch as unknown as typeof fetch,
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
  ): Promise<{ ok: true; value: T } | { ok: false; outcome: { kind: "not-sent" | "unknown"; code: string } }> {
    const guard = createOnePostFetch({
      baseFetch,
      beforePost,
      signal,
      deadline,
      maxBytes: opts.maxBytes ?? MAX_DEFAULT_BYTES,
    })
    currentGuard = guard
    try {
      // Prepare auth before engagement.
      if (signal.aborted) {
        return { ok: false, outcome: { kind: "not-sent", code: "aborted_before_post" } }
      }
      if (Date.now() >= deadline) {
        return { ok: false, outcome: { kind: "not-sent", code: "deadline_before_post" } }
      }
      currentHeaders = await opts.prepareHeaders()
      if (signal.aborted) {
        return { ok: false, outcome: { kind: "not-sent", code: "aborted_before_post" } }
      }
      if (Date.now() >= deadline) {
        return { ok: false, outcome: { kind: "not-sent", code: "deadline_before_post" } }
      }
      const value = await fn()
      return { ok: true, value }
    } catch (err) {
      if (err instanceof OnePostError) {
        return { ok: false, outcome: err.outcome }
      }
      const failure = guard.failure()
      if (failure) return { ok: false, outcome: failure }
      if (guard.engaged) {
        return { ok: false, outcome: { kind: "unknown", code: "error_after_engagement" } }
      }
      // Certain error before engagement (e.g. bad discovery shape surfaced by SDK).
      return { ok: false, outcome: { kind: "not-sent", code: localCode(err) } }
    } finally {
      if (currentGuard === guard) currentGuard = undefined
      currentHeaders = {}
    }
  }

  function assertModern(): void {
    // The SDK must have observed a modern era via discover (pin mode enforces this
    // at connect time, but we keep a local assertion as defense in depth).
    const discover = (client as unknown as { getDiscoverResult?: () => unknown }).getDiscoverResult?.()
    if (!discover) {
      throw new OnePostError({ kind: "not-sent", code: "missing_discover_result" }, "missing discover result")
    }
    const rec = discover as Record<string, unknown>
    // Check the announced revision is the pinned one when present.
    const version = rec.protocolVersion ?? rec.version ?? (rec._meta as Record<string, unknown> | undefined)?.protocolVersion
    if (version !== undefined && version !== PINNED_PROTOCOL) {
      throw new OnePostError({ kind: "not-sent", code: "unexpected_protocol_version" }, "unexpected protocol version")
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
      const result = await (client as unknown as {
        request: (
          req: { method: string; params: Record<string, unknown> },
          schema: unknown,
          options?: Record<string, unknown>,
        ) => Promise<unknown>
      }).request(
        { method: "tools/call", params },
        withInputRequired(passthroughSchema as never),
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
      currentGuard = guard
      try {
        if (signal.aborted) throw new OnePostError({ kind: "not-sent", code: "aborted_before_post" }, "aborted")
        currentHeaders = await opts.prepareHeaders()
        await client.connect(transport)
        // Confirm modern era observed.
        assertModern()
      } catch (err) {
        if (err instanceof OnePostError) throw err
        const failure = guard.failure()
        if (failure) throw new OnePostError(failure, failure.code)
        if (guard.engaged) throw new OnePostError({ kind: "unknown", code: "error_after_engagement" }, messageOf(err))
        throw new OnePostError({ kind: "not-sent", code: localCode(err) }, messageOf(err))
      } finally {
        if (currentGuard === guard) currentGuard = undefined
        currentHeaders = {}
      }
    },

    async listTools(signal: AbortSignal): Promise<readonly unknown[]> {
      const r = await runAttempt(signal, Date.now() + 30_000, () => {}, async () => {
        const res = await client.listTools(undefined, { signal } as never)
        return res.tools as unknown[]
      })
      if (!r.ok) {
        throw new OnePostError(r.outcome, r.outcome.code)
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
