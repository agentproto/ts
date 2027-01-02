import type { TtsProvider, TtsStream } from "@agentproto/voice"
import type { ModelCard, ModelVoice } from "./card.js"
import type { LocalTtsEngine, PrepareOptions } from "./engine.js"
import { LocalTtsError } from "./errors.js"

export interface LocalTtsConfig {
  engine: LocalTtsEngine
  card: ModelCard
  /** Default voice label or id when a call omits `voiceId`. Defaults to the card's first voice. */
  voiceId?: string
  /** Default language when a call omits `language`. Defaults to the card's first language. */
  language?: string
}

export interface LocalTts extends TtsProvider {
  readonly card: ModelCard
  readonly engine: string
  checkInstall(): Promise<void>
  prepare(opts: PrepareOptions): Promise<void>
}

function baseLanguage(language: string): string {
  return language.trim().toLowerCase().split(/[-_]/)[0] ?? ""
}

function plain(label: string): string {
  return label.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError"
}

function abortError(): Error {
  const err = new Error("The operation was aborted")
  err.name = "AbortError"
  return err
}

function validateCard(card: ModelCard, engineId: string): void {
  if (card.engine !== engineId) {
    throw new LocalTtsError(
      "INVALID_CARD",
      `model card "${card.id}" names engine "${card.engine}", but the supplied engine is "${engineId}"`,
    )
  }
  if (card.languages.length === 0) {
    throw new LocalTtsError("INVALID_CARD", `model card "${card.id}" declares no languages`)
  }
  if (card.voices.length === 0) {
    throw new LocalTtsError("INVALID_CARD", `model card "${card.id}" declares no voices`)
  }
  if (!(card.sampleRate > 0)) {
    throw new LocalTtsError("INVALID_CARD", `model card "${card.id}" has an invalid sampleRate`)
  }
}

function resolveLanguage(card: ModelCard, requested: string | undefined): string {
  const raw = (requested ?? card.languages[0])?.trim()
  if (!raw) {
    throw new LocalTtsError(
      "UNSUPPORTED_LANGUAGE",
      `model "${card.id}" needs a language (supported: ${card.languages.join(", ")})`,
    )
  }
  const base = baseLanguage(raw)
  if (!card.languages.some(l => baseLanguage(l) === base)) {
    throw new LocalTtsError(
      "UNSUPPORTED_LANGUAGE",
      `model "${card.id}" does not support language "${raw}" (supported: ${card.languages.join(", ")})`,
    )
  }
  return base
}

function resolveVoice(card: ModelCard, requested: string | undefined, fallbackId: string | undefined): ModelVoice {
  const wanted = (requested ?? fallbackId ?? card.voices[0]!.label).trim()
  const match =
    card.voices.find(v => v.label.toLowerCase() === wanted.toLowerCase() || v.id === wanted) ??
    card.voices.find(v => plain(v.label) === plain(wanted))
  if (!match) {
    throw new LocalTtsError(
      "UNKNOWN_VOICE",
      `model "${card.id}" has no voice "${wanted}" (voices: ${card.voices.map(v => v.label).join(", ")})`,
    )
  }
  return match
}

/**
 * Shared local TTS provider logic. It validates the request against the model
 * card and delegates install check, download and WAV synthesis to the engine.
 */
export function makeLocalTts(cfg: LocalTtsConfig): LocalTts {
  const { engine, card } = cfg
  validateCard(card, engine.id)
  let installChecked = false

  const checkInstall = async (): Promise<void> => {
    try {
      await engine.checkInstall()
      installChecked = true
    } catch (err) {
      if (err instanceof LocalTtsError) throw err
      throw new LocalTtsError(
        "ENGINE_MISSING",
        `local engine "${engine.id}" is missing or unavailable: ${(err as Error).message}`,
        { cause: err },
      )
    }
  }

  const ensureInstall = async (): Promise<void> => {
    if (!installChecked) await checkInstall()
  }

  return {
    slug: "local",
    card,
    engine: engine.id,
    get model() {
      return card.id
    },
    capabilities: {
      streaming: false,
      file: true,
      chunkedInput: false,
      cancel: false,
      languages: [...card.languages],
      outputSampleRates: [card.sampleRate],
    },

    async openStream(): Promise<TtsStream> {
      throw new Error("local tts: no streaming synthesis; use synthesize()")
    },

    async synthesize(input) {
      if (input.signal?.aborted) throw abortError()
      const language = resolveLanguage(card, input.language ?? cfg.language)
      const voice = resolveVoice(card, input.voiceId, cfg.voiceId)
      await ensureInstall()
      let bytes: Uint8Array
      try {
        bytes = await engine.synthesize({
          card,
          text: input.text,
          voice,
          language,
          ...(input.signal ? { signal: input.signal } : {}),
        })
      } catch (err) {
        if (err instanceof LocalTtsError) throw err
        if (isAbortError(err) || input.signal?.aborted) throw err
        throw new LocalTtsError(
          "ENGINE_FAILED",
          `local engine "${engine.id}" failed to synthesize with model "${card.id}": ${(err as Error).message}`,
          { cause: err },
        )
      }
      // On-device synthesis: the run costs nothing, so the cost is a measured
      // zero, not an unknown price.
      return { bytes, mimeType: "audio/wav", costUsd: 0 }
    },

    checkInstall,

    async prepare(opts: PrepareOptions): Promise<void> {
      if (opts?.acknowledge !== true) {
        throw new LocalTtsError(
          "ACKNOWLEDGEMENT_REQUIRED",
          `show the model card for "${card.id}" (${card.downloadSizeMb} MB, ${card.license}) to the user, then call prepare({ acknowledge: true })`,
        )
      }
      if (opts?.signal?.aborted) throw abortError()
      await ensureInstall()
      try {
        await engine.prepare(card, opts.signal ? { signal: opts.signal } : {})
      } catch (err) {
        if (err instanceof LocalTtsError) throw err
        if (isAbortError(err) || opts.signal?.aborted) throw err
        throw new LocalTtsError(
          "ENGINE_FAILED",
          `local engine "${engine.id}" could not prepare model "${card.id}": ${(err as Error).message}`,
          { cause: err },
        )
      }
    },
  }
}

export { LocalTtsError }
