/**
 * A model card describes everything a local TTS provider needs to know about a
 * model without knowing which engine runs it: the engine id, languages,
 * voices, licence, download size, source and number handling. Weights never
 * ship with this package.
 */
export type VoiceGender = "female" | "male" | "neutral"

export interface ModelVoice {
  /** Voice name passed to the engine. */
  label: string
  gender: VoiceGender
  /** Stable catalogue id when the model source publishes one. */
  id?: string
}

export interface NumberNormalization {
  /** Whether the engine spells numbers out before synthesis. */
  enabled: boolean
  /** `language` selects the reading from the synthesis language; `none` leaves text unchanged. */
  mode: "language" | "none"
  description: string
}

export interface ModelCard {
  /** Model id, such as a Hugging Face repository id (`owner/name`). */
  id: string
  /** Engine adapter id that can run this model (`ptts`, for example). */
  engine: string
  /** Base language codes (BCP-47 primary subtags) the model speaks. */
  languages: readonly string[]
  /** Voices the model can speak with. */
  voices: readonly ModelVoice[]
  /** Licence of the weights and voices, shown before download. */
  license: string
  /** Approximate one-time download size in MB, shown before download. */
  downloadSizeMb: number
  /** Human-facing source page for the model. */
  sourceUrl: string
  /** Whether the model is gated and needs terms accepted plus authentication. */
  gated: boolean
  /** Output sample rate, in Hz, of the WAV returned by synthesis. */
  sampleRate: number
  /** How numbers, symbols and dates are normalized before synthesis. */
  numberNormalization: NumberNormalization
}

const GENDER_LABEL: Record<VoiceGender, string> = {
  female: "female",
  male: "male",
  neutral: "neutral",
}

/** Human-readable setup summary with the size and licence the user must see before download. */
export function describeModelCard(card: ModelCard): string {
  const counts = new Map<VoiceGender, number>()
  for (const v of card.voices) counts.set(v.gender, (counts.get(v.gender) ?? 0) + 1)
  const breakdown = [...counts.entries()].map(([g, n]) => `${n} ${GENDER_LABEL[g]}`).join(", ")
  return [
    `Model: ${card.id} (${card.engine})`,
    `Size: ${card.downloadSizeMb} MB${card.gated ? " (gated on the source)" : ""}`,
    `Licence: ${card.license}`,
    `Source: ${card.sourceUrl}`,
    `Languages: ${card.languages.join(", ")}`,
    `Voices: ${card.voices.length}${breakdown ? ` (${breakdown})` : ""}`,
    `Numbers: ${card.numberNormalization.description}`,
  ].join("\n")
}
