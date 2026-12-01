/**
 * voice-elevenlabs generator — reads the ElevenLabs /v1/voices snapshot and
 * emits a CatalogVoice[]-shaped generated TS file.
 *
 * The raw → CatalogVoice mapping lives in
 * `@agentproto/model-catalog/providers` (shared with the runtime
 * live-on-setup path); this generator only fetches, validates, and
 * serializes. Provider-native ids only; no product-specific aliases.
 */

import {
  ElevenLabsVoicesSnapshotSchema,
  mapElevenLabsVoices,
} from "@agentproto/model-catalog/providers"

import type {
  CatalogGenerator,
  CatalogSource,
  GeneratedFiles,
  GeneratorContext,
} from "../types.js"
import { defineGenerator } from "../types.js"
import { serializeVoiceModule } from "./serialize-voices.js"

// `id` MUST match the snapshot filename stem — the framework's
// `ctx.fetchSource` resolves `snapshots/<id>.json` (and is the single,
// dist-safe reader; generators never touch the filesystem themselves).
/**
 * `/v1/voices` with an account key lists the WHOLE account library: premade
 * voices plus `professional` (library voices copied into the account) and
 * `cloned` voices that belong to that account. Those are private to the
 * account (names, owners) and must never land in a committed public
 * snapshot. Only `premade` voices are portable across accounts, so keep
 * only those. The runtime live-on-setup merge of a user's own voices is
 * separate and unaffected.
 */
export function sanitizeElevenLabsVoices(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw
  const obj = raw as { voices?: unknown }
  if (!Array.isArray(obj.voices)) return raw
  return {
    ...obj,
    voices: obj.voices.filter(
      (v) =>
        typeof v === "object" &&
        v !== null &&
        (v as { category?: unknown }).category === "premade",
    ),
  }
}

export const ELEVENLABS_SOURCE: CatalogSource = {
  id: "voice-elevenlabs",
  url: "https://api.elevenlabs.io/v1/voices",
  // Live refresh needs the account key; offline reads ignore this.
  headers: { "xi-api-key": "env:ELEVENLABS_API_KEY" },
  sanitize: sanitizeElevenLabsVoices,
}

const OUTPUT_PATH = "packages/catalog-sync/generated/voice-elevenlabs.generated.ts"

export const voiceElevenlabs: CatalogGenerator = defineGenerator({
  name: "voice:elevenlabs",
  modality: "voice",
  sources: [ELEVENLABS_SOURCE],

  async generate(ctx: GeneratorContext): Promise<GeneratedFiles> {
    // Snapshot-first (refresh re-fetches) — both handled by the framework.
    const snapshot = ElevenLabsVoicesSnapshotSchema.parse(
      await ctx.fetchSource(ELEVENLABS_SOURCE),
    )
    const voices = mapElevenLabsVoices(snapshot)
    return {
      [OUTPUT_PATH]: serializeVoiceModule(
        "voice:elevenlabs",
        "ELEVENLABS_VOICES",
        voices,
      ),
    }
  },
})
