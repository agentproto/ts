/**
 * Langfuse agent-session tracer — a {@link SessionObserver} that projects the
 * per-session stream (prompt in, text/tool/usage events, turn boundaries) into
 * Langfuse traces + generations + tool spans, with native token/cost. It is the
 * SAME tap the transcript writer sits on, so ALL adapters (they converge on the
 * ACP stream) are covered from one place — no per-adapter instrumentation, and
 * the metadata telemetry port stays untouched.
 *
 * Every outbound payload (prompt, assistant text, tool args/results) is passed
 * through a resolved {@link Redactor} at the egress boundary — off by default at
 * the call site (the tracer is only attached when a session opts in), and
 * additionally scrubbable here.
 *
 * Trace labels (docs/operations/langfuse-session-traces.md): the session's
 * `setSessionMetadata` payload is written onto the trace when `recordPrompt`
 * first opens it — `metadata` keeps the raw descriptor values and `tags`
 * carries `origin:<origin>` and `harness:<harness>`. Absent fields are omitted
 * (never `"unknown"`); `origin` is a naming convention, not a new persisted
 * descriptor field.
 *
 * Mapping:
 *   setSessionMetadata  → stash origin/harness/model/account/parent for the trace
 *   recordPrompt        → open the trace once (input = prompt) + a generation for the turn
 *                         (model seeded from the session metadata, if known)
 *   recordEvent text-delta   → accumulate the generation's output
 *   recordEvent tool-call    → span-create (input = tool args), nested under the generation
 *   recordEvent tool-result  → span-update (output = result, ERROR level on failure)
 *   recordEvent usage_update → stash tokens/cost onto the open generation
 *   recordEvent turn-end     → close the generation (output, usageDetails, costDetails) + flush
 *   recordEvent error        → ERROR on the generation (or a trace event)
 *   recordUsageSnapshot      → authoritative cost/tokens onto the turn's generation
 *   close                    → finalize the trace + flush
 */

import {
  createIngestionClient,
  type FlushResult,
  type IngestionClient,
} from "@agentproto/telemetry-langfuse"
import {
  resolveRedactor,
  type JsonValue,
  type Redactor,
  type RedactionField,
  type RedactorSpec,
} from "@agentproto/processor"

import type { SessionObserver, SessionTraceMetadata } from "./sessions/observer.js"
import type { AgentStreamEvent } from "./sessions/types.js"
import type { SessionUsage } from "./accounts/usage.js"

/** Configuration for {@link langfuseSessionTracer}. */
export interface LangfuseSessionTracerConfig {
  readonly publicKey: string
  readonly secretKey: string
  readonly baseUrl: string
  /** Environment label stamped on every Langfuse object (e.g. a guild id). */
  readonly environment?: string
  /** Redactor spec applied to every outbound payload. Default: `"none"`. */
  readonly redactor?: RedactorSpec
  /** Optional fetch implementation (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch
  /** Optional clock (ISO string). Defaults to real time. */
  readonly now?: () => string
}

/** Per-session descriptive metadata carried on the trace (alias of the
 *  observer seam's shape). */
export type LangfuseSessionMetadata = SessionTraceMetadata

/** A session tracer sink — a {@link SessionObserver} with a manual `flush`. */
export interface LangfuseSessionTracer extends SessionObserver {
  /** Stash the session's descriptive metadata; written onto the trace when
   *  `recordPrompt` opens it. Missing fields stay omitted. */
  setSessionMetadata(sessionId: string, meta: SessionTraceMetadata): void
  flush(): Promise<FlushResult>
}

/** Coarse origin type derived for usage rollups (and future tag dimensions). */
export type SessionOriginType = "ci" | "sandbox" | "local"

/**
 * Derive the coarse origin type from a descriptor's existing fields:
 * `origin` starting with `ci:` → `"ci"`, `sandbox:` → `"sandbox"`, any
 * present `sandbox*` field → `"sandbox"`, otherwise `"local"`. Pure and
 * exported so a future rollup "type" dimension can reuse it; the raw lane
 * stays in the trace metadata under `origin` (e.g. `"ci:pr-review"`).
 */
export function sessionOriginType(desc: object): SessionOriginType {
  const rawOrigin = "origin" in desc ? (desc as { origin?: unknown }).origin : undefined
  const origin = typeof rawOrigin === "string" ? rawOrigin : undefined
  if (origin?.startsWith("ci:")) return "ci"
  if (origin?.startsWith("sandbox:")) return "sandbox"
  for (const [key, value] of Object.entries(desc)) {
    if (key.startsWith("sandbox") && value !== undefined && value !== null) return "sandbox"
  }
  return "local"
}

/** Per-turn generation state. */
interface GenerationState {
  readonly id: string
  output: string
  open: boolean
  tokensIn?: number
  tokensOut?: number
  costUsd?: number
  model?: string
}

/** Per-session trace state. */
interface TraceState {
  traceOpened: boolean
  turnIndex: number
  /** The most recent turn's generation (kept after close so a late usage
   *  snapshot can still attach cost to it). */
  generation: GenerationState | null
  /** Set by `setSessionMetadata`; applied at trace creation, and its `model`
   *  seeds every turn's generation (a usage snapshot that carries a model
   *  overrides the seeded value). */
  metadata?: SessionTraceMetadata
}

/**
 * Coerce an arbitrary value (ACP `arguments`/`result`/prompt are typed
 * `unknown`) into a {@link JsonValue} the redactor can walk — deep, total, and
 * cast-free. Non-JSON leaves (bigint, function, symbol, undefined, non-finite
 * numbers) degrade to their string form rather than being dropped.
 */
function toJsonValue(value: unknown): JsonValue {
  if (value === null) return null
  switch (typeof value) {
    case "string":
    case "boolean":
      return value
    case "number":
      return Number.isFinite(value) ? value : String(value)
    case "object": {
      if (Array.isArray(value)) return value.map(toJsonValue)
      const out: { [key: string]: JsonValue } = {}
      for (const [key, entryValue] of Object.entries(value)) {
        out[key] = toJsonValue(entryValue)
      }
      return out
    }
    default:
      return String(value)
  }
}

export function langfuseSessionTracer(
  cfg: LangfuseSessionTracerConfig,
): LangfuseSessionTracer {
  const client: IngestionClient = createIngestionClient(cfg)
  const redactor: Redactor = resolveRedactor(cfg.redactor)
  const clock = cfg.now ?? (() => new Date().toISOString())
  const states = new Map<string, TraceState>()

  const redact = (value: unknown, field: RedactionField, sessionId: string): JsonValue =>
    redactor.redact(toJsonValue(value), { field, sessionId })

  const withEnv = <T extends object>(body: T): T =>
    cfg.environment !== undefined ? { ...body, environment: cfg.environment } : body

  const getState = (sessionId: string): TraceState => {
    let state = states.get(sessionId)
    if (state === undefined) {
      state = { traceOpened: false, turnIndex: 0, generation: null }
      states.set(sessionId, state)
    }
    return state
  }

  /** Fire-and-forget flush from a sync observer method — never throws a turn. */
  const flushSoon = (): void => {
    void client.flush().catch(() => {
      // isolate: a Langfuse outage must never break the session loop
    })
  }

  /** Non-empty metadata entries only — no invented placeholders. */
  const metadataEntries = (meta: SessionTraceMetadata | undefined): Record<string, string> | undefined => {
    if (meta === undefined) return undefined
    const out: Record<string, string> = {}
    const keys = ["origin", "harness", "model", "profileRef", "parentSessionId"] as const
    for (const key of keys) {
      const value = meta[key]
      if (typeof value === "string" && value.length > 0) out[key] = value
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  const metadataTags = (meta: Record<string, string>): string[] => {
    const tags: string[] = []
    if (meta.origin !== undefined) tags.push(`origin:${meta.origin}`)
    if (meta.harness !== undefined) tags.push(`harness:${meta.harness}`)
    return tags
  }

  /** The session's known model, for seeding a generation — absent when the
   *  descriptor carried none, so no placeholder is invented. */
  const metadataModel = (meta: SessionTraceMetadata | undefined): string | undefined => {
    const model = meta?.model
    return typeof model === "string" && model.length > 0 ? model : undefined
  }

  return {
    setSessionMetadata(sessionId: string, meta?: SessionTraceMetadata): void {
      const state = getState(sessionId)
      state.metadata = meta !== undefined ? { ...meta } : undefined
    },

    recordPrompt(sessionId: string, message: unknown): void {
      const state = getState(sessionId)
      const at = clock()
      const input = redact(message, "prompt", sessionId)
      if (!state.traceOpened) {
        state.traceOpened = true
        const metadata = metadataEntries(state.metadata)
        const tags = metadata !== undefined ? metadataTags(metadata) : []
        client.enqueue({
          id: `${sessionId}#trace-create`,
          type: "trace-create",
          timestamp: at,
          body: withEnv({
            id: sessionId,
            name: "agent-session",
            timestamp: at,
            input,
            ...(metadata !== undefined ? { metadata } : {}),
            ...(tags.length > 0 ? { tags } : {}),
          }),
        })
      }
      state.turnIndex += 1
      const genId = `${sessionId}:turn:${state.turnIndex}`
      // Seed the generation's model from the session descriptor: Langfuse prices
      // a generation per model, so a generation created without one stays at
      // cost 0 even when the project defines prices for that model. A later
      // usage snapshot carrying its own model overrides this value.
      const seededModel = metadataModel(state.metadata)
      state.generation = { id: genId, output: "", open: true }
      client.enqueue({
        id: `${genId}#gen-create`,
        type: "generation-create",
        timestamp: at,
        body: withEnv({
          id: genId,
          traceId: sessionId,
          name: `turn:${state.turnIndex}`,
          startTime: at,
          input,
          ...(seededModel !== undefined ? { model: seededModel } : {}),
        }),
      })
    },

    recordEvent(sessionId: string, evt: AgentStreamEvent): void {
      const state = getState(sessionId)
      const gen = state.generation
      const at = clock()
      switch (evt.kind) {
        case "text-delta": {
          if (gen?.open && typeof evt.text === "string") gen.output += evt.text
          return
        }
        case "tool-call": {
          if (evt.toolCallId === undefined) return
          client.enqueue({
            id: `${sessionId}:tool:${evt.toolCallId}#span-create`,
            type: "span-create",
            timestamp: at,
            body: withEnv({
              id: `${sessionId}:tool:${evt.toolCallId}`,
              traceId: sessionId,
              ...(gen ? { parentObservationId: gen.id } : {}),
              name: typeof evt.toolName === "string" ? evt.toolName : "tool",
              startTime: at,
              input: redact(evt.arguments, "tool-args", sessionId),
            }),
          })
          return
        }
        case "tool-result": {
          if (evt.toolCallId === undefined) return
          client.enqueue({
            id: `${sessionId}:tool:${evt.toolCallId}#span-update`,
            type: "span-update",
            timestamp: at,
            body: withEnv({
              id: `${sessionId}:tool:${evt.toolCallId}`,
              traceId: sessionId,
              endTime: at,
              output: redact(evt.result, "tool-result", sessionId),
              ...(evt.isError === true ? { level: "ERROR" } : {}),
            }),
          })
          return
        }
        case "usage_update": {
          if (!gen) return
          if (typeof evt.tokensIn === "number") gen.tokensIn = evt.tokensIn
          if (typeof evt.tokensOut === "number") gen.tokensOut = evt.tokensOut
          if (evt.cost && typeof evt.cost.amount === "number") gen.costUsd = evt.cost.amount
          return
        }
        case "turn-end": {
          if (gen?.open) {
            gen.open = false
            client.enqueue({
              id: `${gen.id}#gen-update`,
              type: "generation-update",
              timestamp: at,
              body: withEnv({
                id: gen.id,
                traceId: sessionId,
                endTime: at,
                output: redact(gen.output, "output", sessionId),
                ...(gen.tokensIn !== undefined || gen.tokensOut !== undefined
                  ? { usageDetails: { input: gen.tokensIn ?? 0, output: gen.tokensOut ?? 0 } }
                  : {}),
                // Same rule as recordUsageSnapshot: `usage_update` frames carry
                // an unpriced route's 0 here (applyUsageRead synthesizes one from
                // the reader), and an explicit 0 would override Langfuse's model
                // price — and a later update omitting costDetails cannot clear
                // it back.
                ...(gen.costUsd !== undefined && gen.costUsd > 0
                  ? { costDetails: { total: gen.costUsd } }
                  : {}),
              }),
            })
          }
          flushSoon()
          return
        }
        case "error": {
          const message = evt.error?.message ?? "error"
          if (gen) {
            client.enqueue({
              id: `${gen.id}#gen-error`,
              type: "generation-update",
              timestamp: at,
              body: withEnv({
                id: gen.id,
                traceId: sessionId,
                level: "ERROR",
                statusMessage: message,
              }),
            })
          }
          return
        }
        default:
          return
      }
    },

    recordUsageSnapshot(sessionId: string, usage: SessionUsage): void {
      const state = states.get(sessionId)
      const gen = state?.generation
      if (!gen) return
      const at = clock()
      // Authoritative cost/tokens from the runtime's own pricing (usage.ts) —
      // merged onto the turn's generation so Langfuse cost == the billing ledger.
      // Only a POSITIVE cost is authoritative: usage.ts reports 0 for routes it
      // cannot price (opencode-go, opencode zen), and an explicit 0 overrides
      // Langfuse's own per-model price table, pinning the generation to cost 0
      // even when the model IS priced there. Omitted, the cost falls back to
      // Langfuse's model pricing; tokens still travel either way.
      const hasTokens = usage.tokensIn !== undefined || usage.tokensOut !== undefined
      const hasCost = usage.costUsd !== undefined && usage.costUsd > 0
      // A zero cost no longer counts as something to send: once it is omitted,
      // a snapshot with neither tokens nor a model would only enqueue an
      // id-only update.
      if (!hasCost && !hasTokens && usage.model === undefined) return
      client.enqueue({
        id: `${gen.id}#gen-usage`,
        type: "generation-update",
        timestamp: at,
        body: withEnv({
          id: gen.id,
          traceId: sessionId,
          ...(usage.model !== undefined ? { model: usage.model } : {}),
          ...(hasTokens
            ? { usageDetails: { input: usage.tokensIn ?? 0, output: usage.tokensOut ?? 0 } }
            : {}),
          ...(hasCost ? { costDetails: { total: usage.costUsd } } : {}),
        }),
      })
    },

    async close(sessionId: string): Promise<void> {
      const state = states.get(sessionId)
      if (state?.traceOpened) {
        const at = clock()
        client.enqueue({
          id: `${sessionId}#trace-output`,
          type: "trace-create",
          timestamp: at,
          body: withEnv({
            id: sessionId,
            name: "agent-session",
            timestamp: at,
            output: { turns: state.turnIndex },
          }),
        })
      }
      states.delete(sessionId)
      await client.flush()
    },

    async closeAll(): Promise<void> {
      states.clear()
      await client.flush()
    },

    flush(): Promise<FlushResult> {
      return client.flush()
    },
  }
}
