import type { ModelCard, ModelVoice } from "./card.js"

export interface PrepareOptions {
  /** Confirms the caller has shown the model card (size and licence) to the user. */
  acknowledge: true
  signal?: AbortSignal
}

export interface LocalSynthesisInput {
  card: ModelCard
  text: string
  /** Resolved voice entry from the card. */
  voice: ModelVoice
  /** Resolved base language code from the card. */
  language: string
  signal?: AbortSignal
}

/**
 * A local speech engine adapter. It has three jobs only: an install check, a
 * model download/prepare step, and synthesis to WAV bytes. All shared
 * validation, voice lookup, language checks and provider wiring live outside
 * the adapter, so adding an engine needs no change to the shared code.
 */
export interface LocalTtsEngine {
  readonly id: string
  /** Checks the runtime or binary is installed; throws `LocalTtsError("ENGINE_MISSING")` when absent. */
  checkInstall(): Promise<void>
  /** Downloads or otherwise prepares the model described by `card`. */
  prepare(card: ModelCard, opts?: { signal?: AbortSignal }): Promise<void>
  /** Synthesizes text to a complete WAV file. */
  synthesize(input: LocalSynthesisInput): Promise<Uint8Array>
}
