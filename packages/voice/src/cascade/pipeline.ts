/**
 * Sequential call pipeline (the local part of the AIP-VOICE cascade engine).
 *
 * PCM inbound (frames from the transport) is aggregated into utterances with
 * a simple silence VAD, transcribed, handed to `onTurn`, and the reply PCM is
 * pushed back through the transport as pcm16 audio messages.
 *
 * The inbound side is split into processors, one module each:
 * `utterance-buffer.ts` (audio in, VAD facts), `stt-stream-state.ts` (streaming
 * STT state), `barge-in.ts` (caller speech over a turn) and
 * `utterance-transcript.ts` (final text of an utterance). This file wires them
 * and runs the turn.
 *
 * Left out on purpose, they stay in the host product: the endpoint and
 * backchannel shadows (observation logs, never read by the pipeline). The STT
 * provider labels are injected.
 *
 * STT/TTS/onTurn are injected so the e2e tests run with mocks.
 */
import { VOICE_DEFAULTS } from "../defaults.js"
import type { SttSession } from "./stt-session.js"
import type { SttDedup } from "./stt-dedup.js"
import { BargeInDetector } from "./barge-in.js"
import { SttStreamState } from "./stt-stream-state.js"
import { rms, UtteranceBuffer } from "./utterance-buffer.js"
import { transcribeUtterance } from "./utterance-transcript.js"

/** The two calls the pipeline makes on its outbound side. */
export interface CascadeTransport {
  send: (msg: Record<string, unknown>) => void | Promise<void>
  isOpen: () => boolean
}

export interface CallPipelineTranscript {
  pcm16: Int16Array
  sampleRate: number
}

export type PlaybackWaitResult = "ready" | "aborted" | "timeout" | "closed"

/** Read-side view of the transport's outbound audio queue. */
export interface CallPlayback {
  /** Audio (ms) accepted by the transport and not yet played. */
  queuedMs: () => number
  /** Resolves once the queue is at or below `ms`. */
  waitBelow: (
    ms: number,
    opts?: { signal?: AbortSignal; timeoutMs?: number }
  ) => Promise<PlaybackWaitResult>
}

export interface BargeInOptions {
  /** Default true. */
  enabled?: boolean
  /** Continuous caller speech needed to cut the assistant off. Default 300 ms. */
  minSpeechMs?: number
  /**
   * Ignore speech this soon after audio starts playing (the first audio of a
   * turn, and again every time playback restarts from an empty queue).
   * Default 500 ms.
   */
  guardMs?: number
  /**
   * Frame RMS (int16 scale) needed to count as caller speech for barge-in.
   * Above the end-of-speech threshold (500) so the faintest residual echo
   * does not cut the assistant off, but low enough that a soft or AGC-attenuated
   * voice still can: a threshold the caller never reaches would make the stop
   * impossible. Default 1000 (about -30 dBFS), a compromise to calibrate on
   * the per-turn `caller audio` log line.
   */
  rms?: number
}

export interface CallPipelineDeps {
  transport: CascadeTransport
  /** Without it the pipeline cannot see the queue: no bound, no settle wait. */
  playback?: CallPlayback
  /**
   * Max audio (ms) allowed to sit in the outbound queue; the TTS write is
   * held (back-pressure) past it. 0 or unset disables the bound.
   */
  outboundQueueMaxMs?: number
  /** Caller talks over the assistant: abort the turn and purge the queue. */
  bargeIn?: BargeInOptions
  /** Silence kept before the first loud frame of an utterance. Default 300 ms. */
  preRollMs?: number
  /** STT: one finished utterance -> final transcript text. */
  transcribe: (
    audio: CallPipelineTranscript,
    opts?: { signal: AbortSignal }
  ) => Promise<string>
  /**
   * Optional streaming STT session (the stream). When provided and ready, the
   * pipeline pushes each frame as the caller speaks and asks for a final at
   * the local VAD end; the utterance only falls back to `transcribe` when the
   * session is not ready, drops, or misses the bounded final timeout. The PCM
   * buffer is kept in parallel so the fallback never loses audio.
   */
  sttStream?: SttSession
  /** Bounded wait for a streaming final after commit. Default 2000 ms. */
  sttFinalTimeoutMs?: number
  /**
   * Transcript dedup (three-guard, see cascade/stt-dedup.ts). Unset: no
   * dedup — the raw pipeline leaves the choice to its caller;
   * `startCascade` mounts one from the kit defaults. A dropped transcript
   * fires no turn and no transcript callback, only a log line.
   */
  sttDedup?: SttDedup
  /**
   * Brain turn. Returns reply PCM (mono s16le) or streams chunks via
   * onChunk (same contract as start-voice-server's onTurn).
   */
  onTurn: (input: {
    text: string
    /** Pipeline-local utterance counter, for log correlation. */
    utteranceId?: number
    onChunk: (pcm: Buffer) => void | Promise<void>
    /** Fires when the turn is abandoned (watchdog) or the call closes. */
    signal?: AbortSignal
    /**
     * Fires ONLY on a confirmed caller barge-in (audio/RMS), before the abort
     * and the outbound purge, so the turn can snapshot what had actually
     * played. Distinct from `signal`, which also covers watchdog/hang-up.
     */
    bargeInSignal?: AbortSignal
  }) => Promise<string | void>
  /** Called with each final transcript (conversation persistence / logs). */
  onTranscript?: (text: string, role: "user" | "assistant") => void
  sampleRate?: number
  /**
   * Sample rate of the PCM chunks returned by `onTurn` (TTS output).
   * Inbound STT frames use `sampleRate`; TTS is 24 kHz (ElevenLabs
   * pcm_24000), so stamping inbound rate on outbound audio plays the
   * reply 1.5x too slow. Default 24000.
   */
  outboundSampleRate?: number
  /** Silence that ends an utterance. Default 700 ms. */
  silenceEndMs?: number
  /** Max utterance length before force-flush. Default 30 s. */
  maxUtteranceMs?: number
  /** Drop audio before this many ms of speech. Default 0 (off). */
  minSpeechMs?: number
  /**
   * Watchdog on STT + brain: it fires when this long passes without
   * progress (utterance start, then each reply chunk accepted by the
   * transport). The turn's AbortSignal fires, any late result is discarded
   * (no transcript, no audio, no further steps) and `processing` is released
   * so the caller's next utterance is not ignored. It does NOT cover audio
   * playing out: a long reply that plays normally is never cut by it (the
   * playback wait has its own bound, queued audio + grace). Default 120 s,
   * 0 disables.
   */
  turnTimeoutMs?: number
  /**
   * Seconds of caller audio transcribed for one utterance, with the provider
   * that produced the text, reported once per utterance for per-call billing.
   */
  onSttUsage?: (usage: { provider: string; seconds: number; model?: string }) => void
  /**
   * Added by the kit (not in the studio pipeline): fired once per processed
   * utterance when its turn ends. `completed` is true when the reply was
   * fully produced and played; `interrupted` when a barge-in, a manual
   * `interrupt()` or a stalled transport cut it. Never fired for a closed
   * call or a turn abandoned by the watchdog.
   */
  onTurnEnd?: (info: { completed: boolean; interrupted: boolean }) => void
  /** Label of the streaming STT in logs and usage. Default `stream`. */
  sttStreamLabel?: string
  /** Label of the file STT fallback in logs and usage. Default `file`. */
  sttFileLabel?: string
  /** Vendor model of the streaming STT, reported on the usage of an utterance it transcribed. */
  sttStreamModel?: string
  /** Vendor model of the file STT, reported on the usage of an utterance it transcribed. */
  sttFileModel?: string
  logPrefix?: string
}

export interface CallPipeline {
  /** Added by the kit: cut the running turn now (manual barge-in). No-op when idle. */
  interrupt: () => void
  /** Feed one inbound PCM frame (mono s16le at `sampleRate`). */
  pushFrame: (pcm: Int16Array) => void
  /** Force-flush a partial utterance (optional). */
  flush: () => Promise<void>
  /** Tear down; pending VAD timers are cleared. */
  close: () => void
  /** Latest user transcript (test observability). */
  lastUserTranscript: string | null
  lastAssistantText: string | null
}

// All tuning values come from defaults.ts (one file, each with its origin).
const V = VOICE_DEFAULTS.cascade
const DEFAULT_SILENCE_MS = V.vad.silenceEndMs.value
const DEFAULT_MAX_UTTERANCE_MS = V.vad.maxUtteranceMs.value
const DEFAULT_TURN_TIMEOUT_MS = V.brain.turnTimeoutMs.value
const RMS_SILENCE_THRESHOLD = V.vad.rmsSilenceThreshold.value
const DEFAULT_BARGE_IN_RMS = V.bargeIn.rms.value
// A queue at or under one frame counts as empty when detecting a restart.
const QUEUE_IDLE_MS = V.playback.queueIdleMs.value
// A short burst of caller-level energy (soft echo leak, cough) that is followed
// by this much quiet while the assistant is talking is dropped instead of piling up
// silence in the buffer.
const BLIP_QUIET_MS = V.vad.blipQuietMs.value
const DEFAULT_PRE_ROLL_MS = V.vad.preRollMs.value
// 300 ms: ~1 syllable pair; below it, coughs, door slams and the assistant's own
// echo leaking past the client AEC trigger spurious cuts. Above ~500 ms the
// caller notices the assistant talking over them. Vapi uses 200, LiveKit 500.
const DEFAULT_BARGE_IN_MS = V.bargeIn.minSpeechMs.value
// the assistant's echo reaches the mic ~100-300 ms after the first audio leaves.
const DEFAULT_BARGE_IN_GUARD_MS = V.bargeIn.guardMs.value
// A dip of up to 80 ms (stop consonants, a breath) does not break a run.
const BARGE_IN_GAP_MS = V.bargeIn.gapMs.value
// Extra time granted on top of the audio still queued before the transport
// is declared dead.
const PLAYBACK_SETTLE_GRACE_MS = V.playback.settleGraceMs.value
const BACKPRESSURE_GRACE_MS = V.playback.backpressureGraceMs.value
export function createCallPipeline(deps: CallPipelineDeps): CallPipeline {
  const sampleRate = deps.sampleRate ?? V.audio.inboundSampleRate.value
  const outboundSampleRate = deps.outboundSampleRate ?? V.audio.outboundSampleRate.value
  const silenceEndMs = deps.silenceEndMs ?? DEFAULT_SILENCE_MS
  const maxUtteranceMs = deps.maxUtteranceMs ?? DEFAULT_MAX_UTTERANCE_MS
  const turnTimeoutMs = deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS
  const preRollSamples = Math.floor(
    ((deps.preRollMs ?? DEFAULT_PRE_ROLL_MS) * sampleRate) / 1000
  )
  const bargeInMinMs = deps.bargeIn?.minSpeechMs ?? DEFAULT_BARGE_IN_MS
  const queueMaxMs = deps.outboundQueueMaxMs ?? 0
  const playback = deps.playback
  const sttStream = deps.sttStream
  const sttFinalTimeoutMs = deps.sttFinalTimeoutMs ?? V.stt.finalTimeoutMs.value
  const log = deps.logPrefix ?? "[call-pipeline]"
  const msOf = (samples: number) => Math.round((samples / sampleRate) * 1000)

  // The inbound side is three processors, each owning its own state:
  //  - `vad`: the audio of the utterance being captured and the VAD facts;
  //  - `stt`: which of that audio reached the streaming STT, and its final;
  //  - `barge`: caller speech over a turn that is already talking.
  // The pipeline wires them and runs the turn (sequential, one at a time).
  const vad = new UtteranceBuffer({ sampleRate, silenceEndMs, preRollSamples })
  const stt = new SttStreamState(sttStream, sttFinalTimeoutMs, preRollSamples)
  const barge = new BargeInDetector({
    enabled: deps.bargeIn?.enabled ?? true,
    minSpeechMs: bargeInMinMs,
    guardMs: deps.bargeIn?.guardMs ?? DEFAULT_BARGE_IN_GUARD_MS,
    rms: deps.bargeIn?.rms ?? DEFAULT_BARGE_IN_RMS,
    gapMs: BARGE_IN_GAP_MS,
  })

  let processing = false
  // An utterance ended while a turn was running: its audio stays buffered and
  // is processed the moment the turn settles (see processUtterance's finally).
  let utteranceDeferred = false
  // When the VAD ended the deferred utterance (and the last loud frame it
  // covered), so its timing logs measure from the real end of speech.
  let deferredEndAt = 0
  let deferredLastLoudAt = 0
  let closed = false
  let activeTurn: AbortController | undefined
  let utteranceSeq = 0
  const pending: Array<Promise<void>> = []

  async function processUtterance(endAt: number = Date.now()): Promise<void> {
    if (processing) {
      // Sequential by design (no overlapping STT/brain/TTS): keep the audio in
      // the buffer instead of dropping it, and say so once per busy period.
      if (!utteranceDeferred || deferredLastLoudAt !== vad.lastLoudAt) {
        deferredEndAt = endAt
        deferredLastLoudAt = vad.lastLoudAt
      }
      if (!utteranceDeferred) {
        utteranceDeferred = true
        console.warn(
          `${log} speech ended while a turn is running, queued for after it`,
          { bufferedMs: msOf(vad.samples) }
        )
      }
      return
    }
    // A deferred utterance ended when the VAD said so, not when its turn got
    // its turn; fresh speech since then moves the end forward.
    const speechEndAt =
      utteranceDeferred && deferredLastLoudAt === vad.lastLoudAt
        ? deferredEndAt
        : endAt
    processing = true
    utteranceDeferred = false
    const controller = new AbortController()
    const { signal } = controller
    const bargeController = new AbortController()
    activeTurn = controller
    barge.beginTurn(() => bargeController.abort())
    // A turn that was abandoned (watchdog), cut by the caller or whose call
    // closed must not advance: checked after every await below.
    const dead = () => signal.aborted || closed
    let watchdog: ReturnType<typeof setTimeout> | undefined
    // Set when the abort is deliberate (barge-in, stalled transport): not a
    // failure, so no "utterance failed" log and no apology.
    let voluntary = false
    let completed = false
    const startAt = vad.speechStartAt
    const trailingMs = vad.lastLoudAt === 0 ? 0 : speechEndAt - vad.lastLoudAt
    const voluntaryAbort = new Promise<void>(resolve => {
      barge.arm(() => {
        voluntary = true
        resolve()
      })
    })
    const stallAbort = (why: string, extra: Record<string, unknown> = {}) => {
      if (dead()) return
      const purgedMs = playback?.queuedMs() ?? 0
      console.warn(
        `${log} playback stalled utt=${id} reason=${why} purged_ms=${Math.round(purgedMs)}`,
        extra
      )
      voluntary = true
      deps.transport.send({ type: "control", event: "interrupt" } as never)
      controller.abort()
    }
    // Inactivity watchdog: re-armed on every sign of progress, disarmed while
    // the transport is playing audio out (that wait has its own bound).
    let rejectWatchdog: (err: Error) => void = () => undefined
    const watchdogFired = new Promise<never>((_, reject) => {
      rejectWatchdog = reject
    })
    watchdogFired.catch(() => undefined)
    const disarmWatchdog = () => clearTimeout(watchdog)
    const armWatchdog = () => {
      disarmWatchdog()
      if (turnTimeoutMs <= 0 || dead()) return
      watchdog = setTimeout(() => {
        controller.abort()
        rejectWatchdog(new Error(`turn exceeded ${turnTimeoutMs}ms`))
      }, turnTimeoutMs)
    }
    const id = ++utteranceSeq
    try {
      const pcm = vad.drain()
      if (pcm.length === 0) return
      const wavMs = msOf(pcm.length)
      const speechMs =
        startAt === 0 ? 0 : Math.max(0, speechEndAt - startAt - trailingMs)
      console.log(
        `${log} vad utterance utt=${id} start_at=${startAt} end_at=${speechEndAt} speech_ms=${speechMs} trailing_silence_ms=${trailingMs} buffered_ms=${wavMs} queued_ms=${Date.now() - speechEndAt}`
      )
      armWatchdog()
      const turn = (async () => {
        const text = await transcribeUtterance({
          pcm,
          sampleRate,
          signal,
          stream: stt,
          hasStream: sttStream !== undefined,
          transcribe: deps.transcribe,
          ...(deps.onSttUsage ? { onSttUsage: deps.onSttUsage } : {}),
          ...(deps.sttDedup ? { sttDedup: deps.sttDedup } : {}),
          streamLabel: deps.sttStreamLabel ?? "stream",
          fileLabel: deps.sttFileLabel ?? "file",
          ...(deps.sttStreamModel ? { streamModel: deps.sttStreamModel } : {}),
          ...(deps.sttFileModel ? { fileModel: deps.sttFileModel } : {}),
          dead,
          log,
          utteranceId: id,
          speechEndAt,
        })
        if (!text) return
        api.lastUserTranscript = text
        deps.onTranscript?.(text, "user")

        const dispatchAt = Date.now()
        console.log(
          `${log} brain dispatch utt=${id} at=${dispatchAt} since_speech_end_ms=${dispatchAt - speechEndAt}`
        )
        let reply = ""
        const returned = await deps.onTurn({
          text,
          utteranceId: id,
          signal,
          bargeInSignal: bargeController.signal,
          onChunk: async chunk => {
            if (dead() || !deps.transport.isOpen()) return
            armWatchdog()
            reply += chunk.toString()
            // Playback (re)starting from an empty queue gets a fresh echo
            // guard: the first audio of a turn, but also a sentence after a
            // filler or a tool wait.
            const restarting = playback
              ? playback.queuedMs() <= QUEUE_IDLE_MS
              : barge.turnAudioAt === 0
            if (restarting) barge.restartGuard(Date.now())
            if (barge.turnAudioAt === 0) {
              barge.turnAudioAt = Date.now()
              console.log(
                `${log} outbound first audio utt=${id} queue_ms=${Math.round(playback?.queuedMs() ?? 0)}`
              )
            }
            await deps.transport.send({
              type: "audio",
              audio: chunk.toString("base64"),
              format: "pcm16",
              sampleRate: outboundSampleRate,
              channels: 1,
              sequenceNumber: 0,
              timestamp: Date.now(),
            } as never)
            if (playback && queueMaxMs > 0) {
              const queued = playback.queuedMs()
              if (queued > queueMaxMs) {
                disarmWatchdog()
                const r = await playback.waitBelow(queueMaxMs, {
                  signal,
                  timeoutMs: queued - queueMaxMs + BACKPRESSURE_GRACE_MS,
                })
                if (r === "timeout") stallAbort("backpressure-timeout")
                armWatchdog()
              }
            }
          },
        })
        disarmWatchdog()
        if (dead()) return
        const assistantText =
          typeof returned === "string" && returned.trim() ? returned : reply
        if (assistantText) {
          api.lastAssistantText = assistantText
          deps.onTranscript?.(assistantText, "assistant")
          deps.sttDedup?.recordAssistantUtterance(assistantText)
        }
        // The turn ends when the caller has heard it, not when the last byte
        // was queued: otherwise the next utterance (and barge-in) would run
        // against audio that is still playing.
        if (playback && barge.turnAudioAt !== 0) {
          const queued = playback.queuedMs()
          if (queued > 0) {
            const r = await playback.waitBelow(0, {
              signal,
              timeoutMs: queued + PLAYBACK_SETTLE_GRACE_MS,
            })
            if (r === "timeout") stallAbort("settle-timeout")
          }
        }
        if (!dead() && !voluntary) completed = true
      })()
      turn.catch(() => undefined)
      const racers: Array<Promise<unknown>> = [
        turn,
        voluntaryAbort,
        watchdogFired,
      ]
      await Promise.race(racers)
    } catch (err) {
      // A hang-up or a deliberate abort is not an error.
      if (!closed && !voluntary) {
        console.error(`${log} utterance failed`, {
          err: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      console.log(
        `${log} caller audio utt=${id} peak_rms=${Math.round(barge.peakRms)} soft_frames=${barge.softFrames} barge_frames=${barge.bargeFrames} barge_rms=${barge.settings.rms} barge_in=${voluntary ? 1 : 0}`
      )
      clearTimeout(watchdog)
      if (!closed && (!signal.aborted || voluntary)) {
        try {
          deps.onTurnEnd?.({ completed, interrupted: voluntary })
        } catch {
          // an observer never affects the turn
        }
      }
      if (activeTurn === controller) activeTurn = undefined
      barge.endTurn()
      processing = false
      // Do not wait for the next inbound frame to notice the queued speech,
      // unless the caller is still talking: the VAD then ends the utterance
      // itself once the sentence is over (cutting it here would split it).
      if (
        utteranceDeferred &&
        !closed &&
        vad.speechSamples > 0 &&
        Date.now() - vad.lastLoudAt >= silenceEndMs
      ) {
        const next = processUtterance()
        pending.push(next)
        void next
      }
    }
  }

  // A burst of noise that was too short to be speech (cough, "mm", echo)
  // can still sit in the buffer, closed by 700 ms of silence and marked as
  // deferred. When the caller then really cuts in, keep only the cut-in (plus
  // pre-roll) as the new utterance, so it is not sent to STT as noise, silence
  // and the first 300 ms of the sentence. A genuine earlier sentence (at least
  // as long as the barge-in minimum) is kept: both go out together.
  const dropLeadingNoise = (runMs: number) => {
    const runSamples = Math.floor((runMs * sampleRate) / 1000)
    const minSamples = Math.floor((bargeInMinMs * sampleRate) / 1000)
    if (vad.speechSamples - runSamples >= minSamples) return
    const keep = runSamples + preRollSamples
    // the stream already heard the dropped chunk. Silence does not change its
    // transcript; a loud chunk might, so only that one forces file STT.
    vad.dropLeading(keep, dropped => stt.trimmed(rms(dropped) >= RMS_SILENCE_THRESHOLD))
    vad.speechSamples = Math.min(vad.speechSamples, runSamples)
    vad.speechStartAt = barge.runStart
    utteranceDeferred = false
  }

  const api = {
    lastUserTranscript: null as string | null,
    lastAssistantText: null as string | null,

    interrupt(): void {
      if (closed || !activeTurn || activeTurn.signal.aborted) return
      const trigger = barge.takeTrigger()
      barge.abort?.()
      activeTurn.abort()
      deps.transport.send({ type: "control", event: "interrupt" } as never)
      trigger?.()
    },

    pushFrame(pcm: Int16Array): void {
      if (closed || pcm.length === 0) return
      const frameMs = (pcm.length / sampleRate) * 1000
      const level = rms(pcm)
      const loud = level >= RMS_SILENCE_THRESHOLD
      const now = Date.now()
      // The local RMS VAD remains the source of truth for end of utterance.
      // Streaming starts on the first loud frame of an utterance and sends the
      // pre-roll buffered before it; only VAD-confirmed speech reaches the stream,
      // so the TTS echo during a reply is never streamed.
      stt.startIfReady(loud && vad.speechSamples === 0, vad.chunks)
      stt.resumeIfMuted(loud, n => vad.tail(n))
      vad.append(pcm)
      stt.feed(pcm)
      if (processing) barge.recordFrame(level, loud)
      if (loud) {
        vad.markLoud(now, pcm.length, now - Math.round(frameMs))
      } else {
        vad.markQuiet(pcm.length)
        if (vad.speechSamples === 0) {
          vad.trimLeadingSilence()
        } else if (
          processing &&
          barge.turnAudioAt !== 0 &&
          vad.speechSamples < Math.floor((bargeInMinMs * sampleRate) / 1000) &&
          now - vad.lastLoudAt >= Math.min(BLIP_QUIET_MS, silenceEndMs)
        ) {
          // Too short to be speech and the assistant is talking: a soft echo leak or
          // a cough. Forget it, so the quiet of the whole reply is not kept,
          // and flush the stream so the echo cannot leak into the next utterance.
          utteranceDeferred = false
          vad.forgetSpeech()
          stt.discardBlip()
        }
      }
      // Caller speech over a turn that already started talking.
      const fire = barge.detect(
        level,
        now,
        frameMs,
        activeTurn !== undefined && !activeTurn.signal.aborted
      )
      if (fire) {
        dropLeadingNoise(fire.speechMs)
        console.log(
          `${log} barge-in triggered utt=${utteranceSeq} speech_ms=${fire.speechMs} peak_rms=${Math.round(fire.peakRms)} purged_ms=${Math.round(playback?.queuedMs() ?? 0)} since_audio_ms=${now - barge.turnAudioAt}`
        )
        // Abort first so no late chunk is queued behind the purge. The
        // barge-in signal fires before the abort/purge so the turn can snapshot
        // the played text against the still-full queue.
        barge.abort?.()
        activeTurn!.abort()
        deps.transport.send({ type: "control", event: "interrupt" } as never)
        fire.trigger()
      }

      const bufferedMs = (vad.samples / sampleRate) * 1000
      const silentMs = vad.lastLoudAt === 0 ? 0 : now - vad.lastLoudAt
      const hasSpeech = vad.speechSamples > 0
      if (
        hasSpeech &&
        (silentMs >= silenceEndMs || bufferedMs >= maxUtteranceMs)
      ) {
        // Commit at the VAD end, before the turn starts, so the stream finishes
        // while the pipeline is still setting up. A deferred utterance (a turn
        // is running) commits when it is finally processed; until then its
        // trailing silence is not streamed (held back) unless the caller
        // speaks again.
        if (!processing && stt.open) {
          stt.commitEarly()
        } else if (processing) {
          stt.holdBack()
        }
        const p = processUtterance(now)
        pending.push(p)
        void p
      }
    },

    async flush(): Promise<void> {
      if (vad.samples > 0 && vad.speechSamples > 0) {
        const p = processUtterance()
        pending.push(p)
        await p
      }
      await Promise.allSettled(pending)
    },

    close(): void {
      closed = true
      if (vad.speechSamples > 0) {
        console.warn(`${log} call closed with untranscribed speech, dropped`, {
          bufferedMs: msOf(vad.samples),
          queuedBehindTurn: utteranceDeferred,
        })
      }
      activeTurn?.abort()
      stt.close()
      vad.clear()
    },
  } as CallPipeline
  return api
}
