/**
 * Duplex comparison harness: replay the same scripted scenario of synthetic
 * PCM16 user audio on several DECLARED realtime providers and measure, per
 * provider, the turn-take latency (scripted end of user speech → first
 * assistant output) and the reaction to an interruption trigger (trigger →
 * interrupt event emitted / assistant output stopping).
 *
 * What it measures: provider logic only — turn taking and interruption
 * handling as the provider's session implements them. What it does NOT
 * measure: audio quality, network latency or real vendor behaviour. The
 * providers under run are FAKE `RealtimeProvider`s; a socket-based fake runs
 * over a fake `VoiceSocketFactory` (`createDuplexSockets`) and its timings are
 * only as real as its script.
 *
 * Zero network, no keys. Deterministic under `vi.useFakeTimers()`: every
 * step and every fake-provider timer is a plain `setTimeout`, and the clock
 * is injectable (`now`, monotonic, default `Date.now`).
 */
import type { RealtimeProvider, VoiceEmit, VoiceSocket, VoiceSocketFactory } from "../types.js"
import { pcmFrame } from "./fakes.js"

// ── Scenario ────────────────────────────────────────────────────────

/**
 * One scripted step. `at` is ms from the start of the run; steps that share
 * an `at` run in scenario order.
 */
export type DuplexScenarioStep =
  /** Synthetic user speech from `at` for `ms` (20 ms mono PCM16 frames, 16 kHz). */
  | { at: number; type: "userAudio"; ms: number }
  /** A vendor-side message delivered to the provider's fake socket (`opts.sockets`). */
  | { at: number; type: "serverEvent"; data: string }
  /** The host calls `session.interrupt()` — the interruption trigger. */
  | { at: number; type: "interrupt" }

export interface DuplexScenario {
  name: string
  steps: readonly DuplexScenarioStep[]
  /**
   * How long the run keeps watching after the last scripted event, so
   * provider-side timers (a logical turn end, a slow cancel) can still fire.
   * Default 500. Must cover the fake's own scripted behaviour.
   */
  settleMs?: number
  /**
   * Metrics are computed from the LAST `userAudio` and LAST `interrupt` step:
   * a scenario measures one turn-take and one interruption. Use one of each.
   */
}

// ── Fake socket factory ─────────────────────────────────────────────

export interface DuplexSocketRecord {
  /** Everything the provider sent on that socket, in order. */
  sent: Array<string | Uint8Array>
  closed: boolean
}

export interface DuplexSockets {
  /** The `VoiceSocketFactory` a fake socket-based provider is built with. */
  factory: VoiceSocketFactory
  /** Vendor side: deliver a text message to every socket this factory made. */
  send(data: string): void
  /** Every socket the factory made so far. */
  readonly sockets: DuplexSocketRecord[]
}

/** A fake `VoiceSocketFactory`: sockets record what the provider sends, and the scenario (or a fake's own server script) can talk back. */
export function createDuplexSockets(): DuplexSockets {
  const sockets: DuplexSocketRecord[] = []
  const deliverers: Array<(data: string) => void> = []
  const factory: VoiceSocketFactory = _url => {
    const cbs: Record<string, unknown[]> = { open: [], message: [], error: [], close: [] }
    const rec: DuplexSocketRecord = { sent: [], closed: false }
    const socket: VoiceSocket = {
      send: data => void rec.sent.push(data),
      close: () => {
        if (rec.closed) return
        rec.closed = true
        ;(cbs.close as Array<(code?: number) => void>).forEach(cb => cb())
      },
      on(event: string, cb: never) {
        ;(cbs as Record<string, unknown[]>)[event]!.push(cb)
      },
    } as VoiceSocket
    deliverers.push(data => {
      if (!rec.closed) (cbs.message as Array<(data: string) => void>).forEach(cb => cb(data))
    })
    sockets.push(rec)
    queueMicrotask(() => (cbs.open as Array<() => void>).forEach(cb => cb()))
    return socket
  }
  return { factory, send: data => deliverers.forEach(d => d(data)), sockets }
}

// ── Run ─────────────────────────────────────────────────────────────

export interface DuplexRunOptions {
  /** Monotonic clock for event timestamps. Default `Date.now`. */
  now?: () => number
  /** Fake vendor side of a socket-based provider; `serverEvent` steps are delivered to it. */
  sockets?: DuplexSockets
}

export type DuplexEventKind =
  | "audio"
  | "userTranscript"
  | "assistantTranscript"
  | "toolCallStart"
  | "toolCallEnd"
  | "interrupt"
  | "responseComplete"
  | "error"

/** One session emit, at ms from the start of the run. */
export interface DuplexEventRecord {
  at: number
  kind: DuplexEventKind
}

export interface DuplexRunResult {
  provider: string
  /**
   * End of the scripted user speech → first assistant output at or after it. Absent if
   * either never happened. Last `userAudio` step wins when the scenario has several.
   */
  turnTakeLatencyMs?: number
  /** The interrupt event was emitted after the trigger. */
  interruptEmitted: boolean
  /** Trigger → interrupt event. Absent when no trigger ran or none was emitted. Last `interrupt` step wins when the scenario has several. */
  interruptReactionMs?: number
  /** Assistant audio events at or after the interrupt (at or after the trigger when none was emitted). Absent when no trigger ran; 0 = the output stopped. */
  audioAfterInterrupt?: number
  /** Every recorded session emit, in order. */
  events: DuplexEventRecord[]
}

const FRAME_MS = 20
const INPUT_RATE = 16_000

export async function runDuplexScenario(
  provider: RealtimeProvider,
  scenario: DuplexScenario,
  opts: DuplexRunOptions = {},
): Promise<DuplexRunResult> {
  const now = opts.now ?? Date.now
  const startedAt = now()
  const at = () => now() - startedAt
  const events: DuplexEventRecord[] = []
  const emit: VoiceEmit = {
    audio: () => void events.push({ at: at(), kind: "audio" }),
    userTranscript: () => void events.push({ at: at(), kind: "userTranscript" }),
    assistantTranscript: () => void events.push({ at: at(), kind: "assistantTranscript" }),
    toolCallStart: () => void events.push({ at: at(), kind: "toolCallStart" }),
    toolCallEnd: () => void events.push({ at: at(), kind: "toolCallEnd" }),
    interrupt: () => void events.push({ at: at(), kind: "interrupt" }),
    responseComplete: () => void events.push({ at: at(), kind: "responseComplete" }),
    error: () => void events.push({ at: at(), kind: "error" }),
  }
  const session = await provider.start({ emit, hooks: {} })

  let userSpeechEndMs: number | undefined
  let interruptAtMs: number | undefined
  let horizon = 0
  const schedule = (t: number, fn: () => void) => {
    horizon = Math.max(horizon, t)
    setTimeout(fn, t)
  }
  const steps = [...scenario.steps].sort((a, b) => a.at - b.at)
  for (const step of steps) {
    if (step.type === "userAudio") {
      userSpeechEndMs = step.at + step.ms
      const frames = Math.ceil(step.ms / FRAME_MS)
      for (let i = 0; i < frames; i++) {
        const ms = Math.min(FRAME_MS, step.ms - i * FRAME_MS)
        schedule(step.at + i * FRAME_MS, () => void session.pushAudio(pcmFrame(ms, INPUT_RATE, i)))
      }
    } else if (step.type === "serverEvent") {
      schedule(step.at, () => opts.sockets?.send(step.data))
    } else {
      interruptAtMs = step.at
      schedule(step.at, () => void session.interrupt())
    }
  }
  const finishAt = Math.max(horizon, userSpeechEndMs ?? 0) + (scenario.settleMs ?? 500)
  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, finishAt)
    ;(timer as { unref?: () => void }).unref?.()
  })
  await session.close()

  const firstAssistant = events.find(
    e => (e.kind === "audio" || e.kind === "assistantTranscript") && userSpeechEndMs !== undefined && e.at >= userSpeechEndMs,
  )
  const turnTakeLatencyMs =
    userSpeechEndMs !== undefined && firstAssistant ? firstAssistant.at - userSpeechEndMs : undefined
  let interruptEmitted = false
  let interruptReactionMs: number | undefined
  let audioAfterInterrupt: number | undefined
  if (interruptAtMs !== undefined) {
    const interruptEvent = events.find(e => e.kind === "interrupt" && e.at >= interruptAtMs)
    const after = interruptEvent ? interruptEvent.at : interruptAtMs
    audioAfterInterrupt = events.filter(e => e.kind === "audio" && e.at >= after).length
    if (interruptEvent) {
      interruptEmitted = true
      interruptReactionMs = interruptEvent.at - interruptAtMs
    }
  }
  return {
    provider: provider.slug,
    ...(turnTakeLatencyMs !== undefined ? { turnTakeLatencyMs } : {}),
    interruptEmitted,
    ...(interruptReactionMs !== undefined ? { interruptReactionMs } : {}),
    ...(audioAfterInterrupt !== undefined ? { audioAfterInterrupt } : {}),
    events,
  }
}

export interface DuplexCompareOptions extends Omit<DuplexRunOptions, "sockets"> {
  /** Per-provider fake vendor side, keyed by provider slug (routes `serverEvent` steps). */
  sockets?: Readonly<Record<string, DuplexSockets>>
}

/** Replay one scenario on several providers, sequentially, and return each run's metrics. */
export async function compareDuplex(
  providers: readonly RealtimeProvider[],
  scenario: DuplexScenario,
  opts: DuplexCompareOptions = {},
): Promise<DuplexRunResult[]> {
  const results: DuplexRunResult[] = []
  for (const provider of providers) {
    const sockets = opts.sockets?.[provider.slug]
    results.push(
      await runDuplexScenario(provider, scenario, {
        ...(opts.now ? { now: opts.now } : {}),
        ...(sockets ? { sockets } : {}),
      }),
    )
  }
  return results
}
