/**
 * The container questions `voice_speak` asks of whatever a provider returns:
 * which file extension goes with a mime type, and how long a raw PCM16 payload
 * plays for. Pure data and arithmetic — no provider, no I/O.
 *
 * A synthesis result is an audio file the caller plays: `audio/wav` and
 * friends are written as they are, and the kit's `audio/pcm` (PCM16
 * little-endian mono, the byte layout every boundary of `@agentproto/voice`
 * uses) is wrapped in a WAVE header first. A container this module does not
 * know is refused rather than written with a guessed extension.
 */

/** Mime type to file extension. Keys are lower-cased, parameters stripped. */
const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/vnd.wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/oga": "oga",
  "audio/opus": "opus",
  "audio/aac": "aac",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/webm": "webm",
}

/** `audio/WAV; charset=binary` becomes `audio/wav`. */
export function normalizeAudioMime(mimeType: string): string {
  return mimeType.split(";")[0]!.trim().toLowerCase()
}

/** True when the provider returned bare PCM16 that needs a WAVE header. */
export function isRawPcm(mimeType: string): boolean {
  return /^audio\/(x-)?pcm$/.test(normalizeAudioMime(mimeType))
}

/** The extension for a playable container, or `undefined` for one we cannot name. */
export function extensionForAudioMime(mimeType: string): string | undefined {
  return AUDIO_EXTENSIONS[normalizeAudioMime(mimeType)]
}

/** Playback length of PCM16 mono at `sampleRate`. */
export function durationSecondsForPcm16(byteLength: number, sampleRate: number): number {
  if (!(sampleRate > 0)) return 0
  return byteLength / 2 / sampleRate
}
