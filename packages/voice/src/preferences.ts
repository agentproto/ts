import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

/** Per-use voice selection (dictation, synthesis, realtime, transcription). */
export type VoiceUse = "dictation" | "synthesis" | "realtime" | "transcription"

export interface VoiceUsePreference {
  /** Configured provider slug (must be a known voice provider). */
  provider?: string
  /** Provider-specific model id. */
  model?: string
  /** Preferred language (BCP-47 / ISO-639). Omit for multilingual mode. */
  language?: string
  /** Preferred voice id/name for synthesis. */
  voice?: string
}

/**
 * Owner-side voice preferences. Stored in the daemon home (never in app/agent
 * process env). Secret values are referenced by provider slug / credential
 * store, not embedded here.
 */
export interface VoicePreferences {
  /** Default provider slug per use. */
  defaults?: Partial<Record<VoiceUse, string>>
  /** Preferred language for dictation/synthesis when the content is not multilingual. */
  language?: string
  /** Default synthesis voice id/name. */
  defaultVoice?: string
  /** Per-use overrides (provider/model/language/voice). */
  uses?: Partial<Record<VoiceUse, VoiceUsePreference>>
}

function resolveHome(home?: string): string {
  return home ?? process.env["AGENTPROTO_HOME"] ?? join(homedir(), ".agentproto")
}

export function voicePreferencesPath(home?: string): string {
  return join(resolveHome(home), "voice-preferences.json")
}

export async function readVoicePreferences(home?: string): Promise<VoicePreferences> {
  try {
    const raw = await readFile(voicePreferencesPath(home), "utf8")
    const v = JSON.parse(raw) as unknown
    if (!v || typeof v !== "object" || Array.isArray(v)) return {}
    return v as VoicePreferences
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
    if (err instanceof SyntaxError) return {}
    throw err
  }
}

export async function writeVoicePreferences(
  prefs: VoicePreferences,
  home?: string,
): Promise<string> {
  const path = voicePreferencesPath(home)
  await mkdir(join(resolveHome(home)), { recursive: true })
  await writeFile(path, JSON.stringify(prefs, null, 2) + "\n", "utf8")
  return path
}
