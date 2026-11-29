/**
 * Transcript processor: one drained utterance to its final user text.
 *
 * The streaming final is taken when it can serve the turn, and the file STT
 * (the PCM buffer is still intact) covers every miss. Seconds are reported for
 * billing, and the dedup guards run before the text becomes a turn.
 */
import type { SttDedup } from "./stt-dedup.js"
import type { SttStreamState, FileReason, DirtyCause } from "./stt-stream-state.js"

export interface TranscribeUtteranceInput {
  pcm: Int16Array
  sampleRate: number
  signal: AbortSignal
  stream: SttStreamState
  /** True when a streaming STT session was configured. */
  hasStream: boolean
  transcribe: (
    audio: { pcm16: Int16Array; sampleRate: number },
    opts?: { signal: AbortSignal }
  ) => Promise<string>
  onSttUsage?: (usage: { provider: string; seconds: number; model?: string }) => void
  sttDedup?: SttDedup
  streamLabel: string
  fileLabel: string
  streamModel?: string
  fileModel?: string
  /** True once the turn was abandoned, cut or the call closed. */
  dead: () => boolean
  log: string
  utteranceId: number
  /** When the VAD ended the utterance (timing logs). */
  speechEndAt: number
}

/** The user's text, or "" when there is nothing to answer (empty, dropped, dead turn). */
export async function transcribeUtterance(i: TranscribeUtteranceInput): Promise<string> {
  const { log, utteranceId: id } = i
  const wavMs = Math.round((i.pcm.length / i.sampleRate) * 1000)
  const sttStart = Date.now()
  let text = ""
  let provider = i.fileLabel
  let usedStream = false
  let whyFile: FileReason | null = null
  let dirtyCause: DirtyCause | null = null
  // A final requested when the VAD ended the utterance (before the turn
  // started) is already in flight; otherwise commit now. The PCM buffer
  // is still intact, so a miss falls back to file STT without losing it.
  const taken = i.stream.take()
  whyFile = taken.why
  dirtyCause = taken.dirtyCause
  if (taken.final) {
    const streamText = await taken.final.catch(() => null)
    if (streamText && streamText.trim()) {
      text = streamText.trim()
      provider = i.streamLabel
      usedStream = true
    } else {
      whyFile = streamText === null ? "timeout" : "empty"
    }
  }
  if (!text && !i.dead()) {
    text = (await i.transcribe({ pcm16: i.pcm, sampleRate: i.sampleRate }, { signal: i.signal })).trim()
  }
  console.log(
    `${log} stt done utt=${id} stt_ms=${Date.now() - sttStart} wav_ms=${wavMs} chars=${text.length} stt_latency_ms=${Date.now() - i.speechEndAt} provider=${provider} fallback=${!usedStream && i.hasStream ? 1 : 0}${!usedStream ? ` reason=${whyFile ?? "disabled"}${dirtyCause ? ` dirty_cause=${dirtyCause}` : ""}` : ""}`
  )
  if (text) {
    try {
      const model = usedStream ? i.streamModel : i.fileModel
      i.onSttUsage?.({
        provider,
        seconds: wavMs / 1000,
        ...(model ? { model } : {}),
      })
    } catch {
      // usage metering never affects the turn
    }
  }
  if (!text || i.dead()) return ""
  // The dedup guards see the transcript before it becomes a turn: a
  // double-fire of the same intent, or the assistant's own TTS coming
  // back through the mic, must not start a reply to itself.
  if (i.sttDedup) {
    const why = i.sttDedup.isAssistantEcho(text)
      ? "assistant-echo"
      : i.sttDedup.isDuplicateRecentText(text)
        ? "duplicate"
        : undefined
    if (why) {
      console.log(`${log} stt dedup dropped utt=${id} reason=${why} chars=${text.length}`)
      return ""
    }
  }
  return text
}
